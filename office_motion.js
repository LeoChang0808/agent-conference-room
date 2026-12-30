/* Stage-driven, illustrative character movement. No agent calls or presence inference. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.OfficeMotion = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const PROJECT = {x:544,y:258,sx:37,sy:18.8};
  function project(point) {
    return {x:PROJECT.x+PROJECT.sx*(point[0]-point[1]),y:PROJECT.y+PROJECT.sy*(point[0]+point[1])};
  }
  function lerp(a,b,t){return [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]}
  function near(a,b,distance){
    const n=Math.hypot(b[0]-a[0],b[1]-a[1]);
    return n ? lerp(a,b,Math.min(0.24,distance/n)) : a.slice();
  }
  function softenedRoute(points){
    // Trim small corners and use a short quadratic arc within that corridor.
    const out=[points[0]];
    for(let i=1;i<points.length-1;i++){
      const corner=points[i], incoming=near(corner,points[i-1],.17), outgoing=near(corner,points[i+1],.17);
      out.push(incoming);
      for(let j=1;j<=7;j++){
        const t=j/7, u=1-t;
        out.push([u*u*incoming[0]+2*u*t*corner[0]+t*t*outgoing[0],u*u*incoming[1]+2*u*t*corner[1]+t*t*outgoing[1]]);
      }
    }
    out.push(points[points.length-1]);return out.map(project);
  }
  function routeMetrics(points){
    const steps=softenedRoute(points),distance=[0];
    for(let i=1;i<steps.length;i++)distance.push(distance[i-1]+Math.hypot(steps[i].x-steps[i-1].x,steps[i].y-steps[i-1].y));
    return {steps,distance,total:distance[distance.length-1]};
  }
  function sample(metrics,progress){
    const p=Math.max(0,Math.min(metrics.total,progress));
    let i=1;
    while(i<metrics.distance.length-1&&metrics.distance[i]<p)i++;
    const from=metrics.steps[i-1],to=metrics.steps[i],len=metrics.distance[i]-metrics.distance[i-1];
    const t=len?(p-metrics.distance[i-1])/len:0;
    return {x:from.x+(to.x-from.x)*t,y:from.y+(to.y-from.y)*t};
  }
  function phaseDestination(phase){
    return phase==="review"?"conference":phase==="proposal"||phase==="revision"?"desk":phase==="idle"||phase==="closed"||phase==="awaiting_human"||phase==="decision"?"lounge":null;
  }
  function joinedMetrics(a,b){
    // The two alternative routes share exactly the same trunk and fork, so a
    // new phase can be requested at any point without teleporting the sprite.
    const steps=a.steps.concat(b.steps.slice(1)),distance=a.distance.concat(b.distance.slice(1).map(d=>a.total+d));
    return {steps,distance,total:a.total+b.total};
  }
  class Track {
    constructor(points,index,loungePoints=null){
      this.routes={conference:routeMetrics(points)};this.junction=0;
      if(loungePoints){
        const trunk=routeMetrics(points.slice(0,2));this.junction=trunk.total;
        this.routes.conference=joinedMetrics(trunk,routeMetrics(points.slice(1)));
        this.routes.lounge=joinedMetrics(trunk,routeMetrics(loungePoints));
      }
      this.branch="conference";this.index=index;this.progress=0;this.pendingBranch=null;
      this.target=0;this.destination=null;this.speed=0;this.delayUntil=0;this.phase=null;this.facing="front";
    }
    get metrics(){return this.routes[this.branch]}
    get location(){
      if(this.progress<=.02)return "desk";
      if(this.progress>=this.metrics.total-.02)return this.branch;
      return "aisle";
    }
    get needsMotion(){return this.pendingBranch!==null||Math.abs(this.target-this.progress)>.02}
    get behavior(){
      if(this.location==="desk"&&phaseDestination(this.phase)==="desk")return "desk";
      if(this.location==="conference"&&this.phase==="review")return "discussion";
      return "idle";
    }
    current(){return sample(this.metrics,this.progress)}
    setPhase(phase,now,reduced){
      const destination=phaseDestination(phase);
      this.phase=destination?phase:null;
      if(!destination||destination==="lounge"&&!this.routes.lounge){
        // Unknown or unavailable: freeze at the current location, never infer work.
        this.destination=null;this.pendingBranch=null;this.target=this.progress;this.speed=0;this.facing="front";return;
      }
      if(reduced){
        if(destination!=="desk")this.branch=destination;
        this.progress=this.target=destination==="desk"?0:this.metrics.total;
        this.destination=destination;this.pendingBranch=null;this.speed=0;this.facing="front";return;
      }
      if(destination===this.destination)return; // repeated polls never restart routes
      const previousTarget=this.target,wasMoving=this.needsMotion;
      this.destination=destination;this.pendingBranch=null;
      if(destination==="desk")this.target=0;
      else if(destination===this.branch)this.target=this.metrics.total;
      else if(this.progress<=this.junction+.00001){this.branch=destination;this.target=this.metrics.total;}
      else{this.pendingBranch=destination;this.target=this.junction;}
      const reversal=(previousTarget-this.progress)*(this.target-this.progress)<0;
      // The lounge entrance is shared: longer stagger avoids following too closely.
      this.delayUntil=now+(wasMoving||reversal?0:this.index*(destination==="lounge"?3350:230));
      if(reversal)this.speed=Math.min(this.speed,30);
    }
    advance(seconds,now){
      if(!this.needsMotion||now<this.delayUntil){if(!this.needsMotion)this.speed=0;return false;}
      const dt=Math.max(0,Math.min(seconds,.055));
      const remaining=Math.abs(this.target-this.progress),sign=Math.sign(this.target-this.progress);
      this.speed=Math.min(65,this.speed+135*dt,22+remaining*2.4);
      const old=this.current();
      this.progress+=sign*Math.min(remaining,this.speed*dt);
      if(Math.abs(this.target-this.progress)<=.02){
        this.progress=this.target;
        if(this.pendingBranch){this.branch=this.pendingBranch;this.pendingBranch=null;this.target=this.metrics.total;}
        else{this.speed=0;this.facing="front";return true;}
      }
      const next=this.current(),dx=next.x-old.x;
      this.facing=Math.abs(dx)<.08?"front":dx<0?"left":"right";
      return true;
    }
  }
  const agents=["GPT","Claude","Grok"];
  const conferenceLabel={GPT:[-31,8],Claude:[17,-103],Grok:[43,8]};
  const loungeLabel={GPT:[-12,8],Claude:[0,-104],Grok:[30,8]};
  function setAttr(node,key,value){if(node.getAttribute(key)!==value)node.setAttribute(key,value)}
  function create(svg,options={}){
    if(!svg)return {setPhase(){}};
    const layer=svg.querySelector("#agent-characters");
    if(!layer)return {setPhase(){}};
    const media=options.media||window.matchMedia("(prefers-reduced-motion: reduce)");
    const now=options.now||(()=>performance.now());
    const raf=options.raf||window.requestAnimationFrame.bind(window);
    const cancel=options.cancel||window.cancelAnimationFrame.bind(window);
    const items=agents.map((agent,i)=>{
      const node=layer.querySelector("#avatar-"+agent);
      const points=node.dataset.route.split(";").map(p=>p.split(",").map(Number));
      const lounge=node.dataset.loungeRoute.split(";").map(p=>p.split(",").map(Number));
      return {agent,node,track:new Track(points,i,lounge),label:node.querySelector(".avatar-label"),walking:false};
    });
    let requestedPhase=null,frame=null,last=null,currentOrder="",initialPlacement=true;
    function apply(){
      for(const it of items){
        const t=it.track,p=t.current(),location=t.location;
        setAttr(it.node,"transform",`translate(${p.x.toFixed(2)} ${p.y.toFixed(2)})`);
        setAttr(it.node,"data-location",location);
        setAttr(it.node,"data-motion",it.walking?"walking":"idle");
        setAttr(it.node,"data-facing",it.walking?t.facing:"front");
        setAttr(it.node,"data-behavior",it.walking?"idle":t.behavior);
        const w=Number(it.label.dataset.labelWidth);
        const off=location==="conference"?conferenceLabel[it.agent]:location==="lounge"?loungeLabel[it.agent]:[0,8];
        const value=`translate(${-w/2+off[0]}px,${off[1]}px)`;
        if(it.label.style.transform!==value)it.label.style.transform=value;
      }
      // Characters nearer the camera cover those farther away, not vice versa.
      const sorted=items.slice().sort((a,b)=>a.track.current().y-b.track.current().y);
      const order=sorted.map(it=>it.agent).join(",");
      if(order!==currentOrder){
        for(const it of sorted)layer.appendChild(it.node);
        currentOrder=order;
      }
    }
    function tick(stamp){
      frame=null;
      const dt=last===null?0:(stamp-last)/1000;last=stamp;
      for(const it of items){
        const moved=it.track.advance(dt,stamp);
        it.walking=!!(moved&&it.track.needsMotion);
      }
      apply();
      if(items.some(it=>it.track.needsMotion))frame=raf(tick);
      else last=null;
    }
    function sync(phase,force=false){
      phase=phaseDestination(phase)?phase:null;
      if(!force&&phase===requestedPhase)return;
      requestedPhase=phase;
      const stamp=now(),initialIdle=initialPlacement&&phaseDestination(phase)==="lounge";
      if(phase!==null)initialPlacement=false;
      for(const it of items){
        it.track.setPhase(phase,stamp,media.matches||initialIdle);
        if(!it.track.needsMotion||media.matches)it.walking=false;
      }
      apply();
      if(items.some(it=>it.track.needsMotion)){
        if(frame===null){last=null;frame=raf(tick)}
      }else if(frame!==null){cancel(frame);frame=null;last=null}
    }
    const motionPref=()=>sync(requestedPhase,true);
    if(media.addEventListener)media.addEventListener("change",motionPref);
    else if(media.addListener)media.addListener(motionPref);
    apply();
    return {setPhase:phase=>sync(phase), stop:()=>{if(frame!==null)cancel(frame);frame=null;last=null}};
  }
  return {project,routeMetrics,sample,phaseDestination,Track,create};
});
