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
  // Ambient art uses real browser-local time, but a wholly synthetic weather
  // model. Stable local four-hour slots means polling/reloading cannot flicker
  // conditions. No geolocation, networking, or agent state is used.
  const SEASONS={
    winter:{sunrise:7,sunset:17,sunRadius:10,weights:[.61,.15,.06,.18]},
    spring:{sunrise:6,sunset:18.5,sunRadius:13,weights:[.70,.17,.13,0]},
    summer:{sunrise:5.5,sunset:19.5,sunRadius:19,weights:[.78,.12,.10,0]},
    autumn:{sunrise:6.5,sunset:18,sunRadius:12,weights:[.72,.16,.12,0]}
  };
  const SKY={
    night:["#111d38","#263a5b","#4f6580"],
    twilight:["#3a4c78","#bd8496","#f4c193"],
    day:["#254d7c","#79abc8","#c8dce1"],
    summer:["#205c9c","#75bce4","#d5edf2"],
    winter:["#355d85","#8cb3cc","#dce7ed"],
    cloudy:["#555e76","#879caa","#c5cfce"],
    rain:["#283b51","#587482","#9aaeb6"],
    snow:["#65798e","#9eabb9","#d9e5eb"]
  };
  const CITY_DAY=["#587b96","#6c90a5","#4e6c85","#8eb1bf"];
  const CITY_NIGHT=["#23374d","#2d425a","#182b41","#394c65"];
  const clamp=x=>Math.max(0,Math.min(1,x));
  const smooth=x=>{x=clamp(x);return x*x*(3-2*x)};
  const mix=(a,b,t)=>"#"+[1,3,5].map(i=>Math.round(parseInt(a.slice(i,i+2),16)*(1-t)+parseInt(b.slice(i,i+2),16)*t).toString(16).padStart(2,"0")).join("");
  const paletteMix=(a,b,t)=>a.map((value,i)=>mix(value,b[i],t));
  function seasonOf(month){
    // Stylized northern-hemisphere office seasons, not a geographic inference.
    return month===11||month<2?"winter":month<5?"spring":month<8?"summer":"autumn";
  }
  function weatherSlot(date){return [date.getFullYear(),date.getMonth()+1,date.getDate(),Math.floor(date.getHours()/4)].join("-")}
  function weatherRoll(key){
    let n=0x811c9dc5;
    for(let i=0;i<key.length;i++)n=Math.imul(n^key.charCodeAt(i),0x01000193);
    n^=n>>>16;n=Math.imul(n,0x85ebca6b);n^=n>>>13;n=Math.imul(n,0xc2b2ae35);n^=n>>>16;
    return (n>>>0)/0x100000000;
  }
  function selectWeather(season,roll){
    const weights=SEASONS[season].weights;
    return roll<weights[0]?"clear":roll<weights[0]+weights[1]?"cloudy":roll<1-weights[3]?"rain":"snow";
  }
  function clockAngles(date){
    const sec=date.getSeconds(),minute=date.getMinutes()+sec/60,hour=date.getHours()%12+minute/60;
    return {hour:hour*30,minute:minute*6,second:sec*6};
  }
  function atmosphereAt(date,roll=weatherRoll(weatherSlot(date))){
    const season=seasonOf(date.getMonth()),cfg=SEASONS[season];
    const time=date.getHours()+date.getMinutes()/60+date.getSeconds()/3600;
    const weather=selectWeather(season,roll);
    // Sunrise/sunset are approximate art-direction choices, not local forecasts.
    // Gradual twilight over about an hour on either side of sunrise/sunset,
    // with continuous palette interpolation and a seasonal arc.
    const sunProgress=clamp((time-cfg.sunrise)/(cfg.sunset-cfg.sunrise));
    const intoDay=smooth((time-cfg.sunrise+1)/2);
    const outOfDay=smooth((cfg.sunset-time+1)/2);
    const day=Math.min(intoDay,outOfDay);
    const twilight=(1-Math.abs(day*2-1))*.84;
    const clear=season==="summer"?SKY.summer:season==="winter"?SKY.winter:SKY.day;
    const daySky=weather==="clear"?clear:SKY[weather];
    const nightSky=weather==="clear"?SKY.night:paletteMix(SKY.night,daySky,.12);
    const sky=paletteMix(paletteMix(nightSky,daySky,day),SKY.twilight,twilight*(weather==="clear"?.84:.30));
    const cloudOpacity=weather==="clear"?0:weather==="cloudy"?.85:.98;
    return {season,weather,slot:weatherSlot(date),day,sky,
      sunOpacity:weather==="clear"?day:0,
      sunX:30+sunProgress*430,sunY:104-71*Math.sin(sunProgress*Math.PI),sunRadius:cfg.sunRadius,
      moonOpacity:weather==="clear"?1-day:0,
      starOpacity:weather==="clear"?1-day:0,
      clearCloudOpacity:weather==="clear"?.35+.39*day:0,
      clearCloudFill:mix("#687d99","#f0f8fb",day),
      cloudOpacity,cloudFill:mix("#43516b",weather==="rain"?"#9aabb5":"#dae5ed",day),
      daylight:day*(weather==="clear"?(season==="summer"?1.35:1):.26),
      city:paletteMix(CITY_NIGHT,CITY_DAY,day),cityLight:mix("#ffdc94","#c3d4d4",day),
      cityLightOpacity:.85+.15*day};
  }
  function createAtmosphere(svg,options={}){
    const clock=svg.querySelector("#office-clock");
    if(!clock)return {syncCloudDrift(){},stop(){}};
    const query=id=>svg.querySelector("#office-"+id);
    const layers=["sky-top","sky-middle","sky-bottom","stars","sun","sun-core","moon","clear-clouds","clouds","rain","snow","clock-title","clock-hour","clock-minute","clock-second"].reduce((m,id)=>(m[id]=query(id),m),{});
    const buildings=Array.from(svg.querySelectorAll(".office-city-building"));
    const cityLights=Array.from(svg.querySelectorAll(".office-city-light"));
    const daylight=Array.from(svg.querySelectorAll(".office-daylight"));
    const snowCaps=Array.from(svg.querySelectorAll(".office-snow-cap"));
    const clearClouds=[[query("clear-cloud-near"),143000,0],[query("clear-cloud-far"),191000,97000]];
    let lastMinute=null,lastSecond=null,lastDate=null,timer=null,stopped=false,lastWeather=null;
    const dateNow=options.dateNow||(()=>new Date());
    const schedule=options.schedule||((fn,delay)=>window.setTimeout(fn,delay));
    const unschedule=options.unschedule||((id)=>window.clearTimeout(id));
    const doc=options.document||svg.ownerDocument;
    function syncCloudDrift(stamp=dateNow().getTime()){
      // Anchor each loop to wall time so a reload keeps its phase. Between
      // updates CSS runs the transform without any animation-frame callbacks.
      for(const [node,duration,offset] of clearClouds){
        node.style.setProperty("--drift-duration",duration+"ms");
        node.style.setProperty("--drift-delay","-"+((stamp+offset)%duration)+"ms");
      }
    }
    function tick(){
      if(stopped)return;
      if(timer!==null){unschedule(timer);timer=null}
      if(doc.hidden)return;
      const date=dateNow(),stamp=date.getTime(),sec=Math.floor(stamp/1000),localKey=weatherSlot(date);
      // Clock uses the wall's unprojected local plane. Projected transform stays
      // on the parent; hands remain aligned with its twelve hour markers.
      if(sec!==lastSecond){
        for(const [hand,angle] of Object.entries(clockAngles(date)))setAttr(layers["clock-"+hand],"transform",`rotate(${angle.toFixed(2)})`);
        lastSecond=sec;
      }
      const key=[Math.floor(stamp/60000),date.getTimezoneOffset(),localKey].join(":");
      if(key!==lastMinute||lastDate!==doc.documentElement.lang){
        const a=atmosphereAt(date);
        if(a.weather==="clear"&&lastWeather!=="clear")syncCloudDrift(stamp);
        setAttr(svg,"data-office-weather",a.weather);
        lastWeather=a.weather;
        setAttr(svg,"data-office-season",a.season);
        for(const [i,name] of ["sky-top","sky-middle","sky-bottom"].entries())setAttr(layers[name],"stop-color",a.sky[i]);
        for(const [name,value] of [["stars",a.starOpacity],["sun",a.sunOpacity],["moon",a.moonOpacity],["clear-clouds",a.clearCloudOpacity],["clouds",a.cloudOpacity],["rain",a.weather==="rain"?.84:0],["snow",a.weather==="snow"?1:0]])setAttr(layers[name],"opacity",value.toFixed(3));
        setAttr(layers.sun,"transform",`translate(${a.sunX.toFixed(2)} ${a.sunY.toFixed(2)})`);
        setAttr(layers["sun-core"],"r",String(a.sunRadius));
        setAttr(layers["clear-clouds"],"fill",a.clearCloudFill);
        setAttr(layers.clouds,"fill",a.cloudFill);
        for(const node of buildings)setAttr(node,"fill",a.city[Number(node.dataset.cityTone)]);
        for(const node of cityLights){setAttr(node,"fill",a.cityLight);setAttr(node,"opacity",a.cityLightOpacity.toFixed(2))}
        for(const node of daylight)setAttr(node,"opacity",(Number(node.dataset.daylight)*a.daylight).toFixed(3));
        for(const node of snowCaps)setAttr(node,"opacity",a.weather==="snow"?".86":"0");
        const lang=doc.documentElement.lang,zh=String(lang).startsWith("zh");
        // No announcement loop; the title is inspectable without a live region.
        layers["clock-title"].textContent=(zh?"本機時間 ":"Local time ")+date.toLocaleTimeString(zh?"zh-TW":"en",{hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
        lastMinute=key;lastDate=lang;
      }
      timer=schedule(tick,Math.max(40,1000-(stamp%1000)+12));
    }
    function visibility(){
      setAttr(svg,"data-office-hidden",String(doc.hidden));
      tick();
    }
    doc.addEventListener("visibilitychange",visibility);
    visibility();
    return {syncCloudDrift,stop(){stopped=true;if(timer!==null)unschedule(timer);doc.removeEventListener("visibilitychange",visibility)}};
  }
  const agents=["GPT","Claude","Grok"];
  function setAttr(node,key,value){if(node.getAttribute(key)!==value)node.setAttribute(key,value)}
  function createAvatarBubble(svg,items,raf,cancel){
    const scene=svg.parentElement,doc=svg.ownerDocument;
    const bubble=scene.querySelector(".avatar-bubble");
    const windowFrame=svg.querySelector(".office-window-bounds");
    const name=bubble.querySelector("span"),dot=bubble.querySelector(".scene-status");
    const hits=new Map(items.map(({trigger})=>[trigger,trigger.querySelector(".avatar-hit")]));
    const events=new AbortController();
    const {signal}=events;
    let hovered=null,focused=null,tapped=null,active=null,frame=null,preferFocus=false;

    function position(){
      if(!active)return;
      const room=scene.getBoundingClientRect(),canvas=svg.getBoundingClientRect();
      const head=hits.get(active).getBoundingClientRect();
      const center=head.left+head.width/2;
      const {width,height}=bubble.getBoundingClientRect();
      const edge=6,gap=5,idealTop=head.top-height-gap,minLeft=canvas.left+edge;
      const matrix=windowFrame.getScreenCTM();
      const [bottomLeft,bottomRight,,topLeft]=Array.from(windowFrame.points,point=>point.matrixTransform(matrix));
      const slope=(bottomRight.y-bottomLeft.y)/(bottomRight.x-bottomLeft.x);
      const neighbors=[...hits].filter(([trigger])=>trigger!==active)
        .map(([,hit])=>hit.getBoundingClientRect()).sort((a,b)=>b.right-a.right);
      const centered=Math.max(minLeft,Math.min(center-width/2,canvas.right-width-edge));

      function belowWindow(y){
        let left=centered;
        const from=Math.max(left,bottomLeft.x),to=Math.min(left+width,bottomRight.x);
        if(from<to&&y+height+gap>=topLeft.y+slope*(from-topLeft.x)-2
          &&y<=bottomLeft.y+slope*(to-bottomLeft.x)+2){
          // The projected sill drops toward the right. Move left until the
          // whole bubble clears it, keeping the tail toward the portrait.
          const rightLimit=Math.max(bottomLeft.x,bottomLeft.x+(y-bottomLeft.y-3)/slope);
          left=Math.min(left,rightLimit-width-2);
        }
        return left;
      }

      function clearPortraits(left,y){
        for(const other of neighbors){
          const rx=other.width/2+1,ry=other.height/2+1;
          const x=other.left+other.width/2,cy=other.top+other.height/2;
          const dy=Math.max(y-cy,cy-y-height,0)/ry;
          if(dy>=1)continue;
          const reach=rx*Math.sqrt(1-dy*dy);
          if(left<x+reach&&left+width>x-reach)left=x-reach-width;
        }
        return left;
      }

      let top=idealTop,left=clearPortraits(belowWindow(idealTop),idealTop),best=Infinity;
      // Try the portrait's own height first. Lifting above a neighbor is
      // useful only if that keeps the label closer than shifting aside.
      for(const y of [idealTop,...neighbors.map(other=>other.top-height-gap)]){
        if(y>idealTop||y<canvas.top+edge)continue;
        const x=clearPortraits(belowWindow(y),y);
        if(x<minLeft)continue;
        const distance=Math.max(x+9-center,center-x-width+9,0)+(idealTop-y)*1.3;
        if(distance<best){left=x;top=y;best=distance}
      }
      // On wider views the glazing itself can fit the whole bubble between
      // its perimeter rails, without the longer offset around the sill.
      const trim=4;
      const minGlassLeft=bottomLeft.x+trim,maxGlassLeft=bottomRight.x-width-trim;
      if(minGlassLeft<=maxGlassLeft){
        const x=Math.max(minGlassLeft,Math.min(centered,maxGlassLeft));
        const y=Math.min(idealTop,bottomLeft.y+slope*(x-bottomLeft.x)-height-gap-trim);
        const topRail=topLeft.y+slope*(x+width-topLeft.x)+trim;
        const distance=Math.max(x+9-center,center-x-width+9,0)+(idealTop-y)*1.3;
        if(y>=topRail&&y>=canvas.top+edge&&clearPortraits(x,y)===x&&distance<best){
          left=x;
          top=y;
        }
      }
      left=Math.max(minLeft,left);
      bubble.style.transform="translate("+(left-room.left)+"px,"+(Math.max(canvas.top+edge,top)-room.top)+"px)";
      bubble.style.setProperty("--bubble-tail",Math.max(9,Math.min(center-left,width-9))+"px");
    }
    function follow(){
      frame=null;
      position();
      if(active&&!doc.hidden&&svg.dataset.officeReduced!=="true")frame=raf(follow);
    }
    function refresh(){
      if(frame!==null){cancel(frame);frame=null}
      follow();
    }
    function render(){
      const next=tapped||(preferFocus?focused||hovered:hovered||focused);
      if(next===active)return;
      active?.setAttribute("aria-expanded","false");
      active=next;
      if(active){
        active.setAttribute("aria-expanded","true");
        name.textContent=active.getAttribute("aria-label");
        dot.dataset.state=active.closest(".agent-avatar").dataset.state;
      }
      bubble.dataset.open=String(Boolean(active));
      refresh();
    }
    function dismiss(){
      hovered=focused=tapped=null;
      render();
    }
    for(const {trigger} of items){
      trigger.addEventListener("pointerenter",event=>{
        if(event.pointerType!=="mouse")return;
        hovered=trigger;
        tapped=null;
        preferFocus=false;
        render();
      },{signal});
      trigger.addEventListener("pointerleave",()=>{
        if(hovered===trigger){hovered=null;render()}
      },{signal});
      trigger.addEventListener("focus",()=>{
        if(!trigger.matches(":focus-visible"))return;
        focused=trigger;
        preferFocus=true;
        render();
      },{signal});
      trigger.addEventListener("blur",()=>{
        if(focused===trigger)focused=null;
        if(tapped===trigger)tapped=null;
        render();
      },{signal});
      trigger.addEventListener("click",event=>{
        if(event.pointerType==="mouse"&&event.detail!==0)return;
        focused=hovered=null;
        tapped=tapped===trigger?null:trigger;
        render();
      },{signal});
      trigger.addEventListener("keydown",event=>{
        if(event.key!=="Enter"&&event.key!==" ")return;
        event.preventDefault();
        hovered=tapped=null;
        focused=trigger;
        preferFocus=true;
        render();
      },{signal});
    }
    doc.addEventListener("pointerdown",event=>{
      if(tapped&&!event.target.closest(".avatar-trigger"))dismiss();
    },{signal,capture:true});
    doc.addEventListener("keydown",event=>{
      if(active&&event.key==="Escape")dismiss();
    },{signal});
    doc.addEventListener("visibilitychange",refresh,{signal});
    const resize=new ResizeObserver(position);
    resize.observe(scene);
    resize.observe(svg);
    return {
      refresh,
      setState(item,state){
        item.node.dataset.state=state;
        if(active===item.trigger)dot.dataset.state=state;
      },
      stop(){dismiss();resize.disconnect();events.abort()}
    };
  }

  function create(svg,options={}){
    if(!svg)return {setPhase(){},setLite(){},setAvatarState(){}};
    const layer=svg.querySelector("#agent-characters");
    if(!layer)return {setPhase(){},setLite(){},setAvatarState(){}};
    const atmosphere=createAtmosphere(svg,options.atmosphere);
    const media=options.media||window.matchMedia("(prefers-reduced-motion: reduce)");
    const doc=svg.ownerDocument;
    let lite=Boolean(options.lite),reduced=lite||media.matches;
    setAttr(svg,"data-office-reduced",String(reduced));
    const now=options.now||(()=>performance.now());
    const raf=options.raf||window.requestAnimationFrame.bind(window);
    const cancel=options.cancel||window.cancelAnimationFrame.bind(window);
    const items=agents.map((agent,i)=>{
      const node=layer.querySelector("#avatar-"+agent);
      const points=node.dataset.route.split(";").map(p=>p.split(",").map(Number));
      const lounge=node.dataset.loungeRoute.split(";").map(p=>p.split(",").map(Number));
      return {agent,node,track:new Track(points,i,lounge),trigger:node.querySelector(".avatar-trigger"),walking:false};
    });
    const bubble=createAvatarBubble(svg,items,raf,cancel);
    let requestedPhase=null,frame=null,last=null,currentOrder="",initialPlacement=true;
    function apply(){
      for(const it of items){
        const t=it.track,p=t.current(),location=t.location;
        setAttr(it.node,"transform",`translate(${p.x.toFixed(2)} ${p.y.toFixed(2)})`);
        setAttr(it.node,"data-location",location);
        setAttr(it.node,"data-motion",it.walking?"walking":"idle");
        setAttr(it.node,"data-facing",it.walking?t.facing:"front");
        setAttr(it.node,"data-behavior",it.walking?"idle":t.behavior);
      }
      // Characters nearer the camera cover those farther away, not vice versa.
      const sorted=items.slice().sort((a,b)=>a.track.current().y-b.track.current().y);
      const order=sorted.map(it=>it.agent).join(",");
      if(order!==currentOrder){
        // Moving the focused SVG node would drop keyboard focus mid-route.
        let next=null;
        for(const {node,trigger} of sorted.reverse()){
          if(trigger!==doc.activeElement&&node.nextElementSibling!==next)layer.insertBefore(node,next);
          next=node;
        }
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
    function syncFrame(){
      if(!doc.hidden&&items.some(it=>it.track.needsMotion)){
        if(frame===null)frame=raf(tick);
      }else if(frame!==null){cancel(frame);frame=null;last=null}
    }
    function sync(phase,force=false){
      phase=phaseDestination(phase)?phase:null;
      if(!force&&phase===requestedPhase)return;
      requestedPhase=phase;
      const stamp=now(),initialIdle=initialPlacement&&phaseDestination(phase)==="lounge";
      if(phase!==null)initialPlacement=false;
      for(const it of items){
        it.track.setPhase(phase,stamp,reduced||initialIdle);
        if(!it.track.needsMotion)it.walking=false;
      }
      apply();
      bubble.refresh();
      syncFrame();
    }
    function motionPref(){
      const next=lite||media.matches;
      if(next===reduced)return;
      reduced=next;
      if(!reduced&&svg.getAttribute("data-office-weather")==="clear")atmosphere.syncCloudDrift();
      setAttr(svg,"data-office-reduced",String(reduced));
      sync(requestedPhase,true);
    }
    doc.addEventListener("visibilitychange",syncFrame);
    if(media.addEventListener)media.addEventListener("change",motionPref);
    else if(media.addListener)media.addListener(motionPref);
    apply();
    return {
      setPhase:phase=>sync(phase),
      setLite(enabled){lite=enabled;motionPref()},
      setAvatarState(agent,state){bubble.setState(items.find(item=>item.agent===agent),state)},
      stop(){
        if(frame!==null)cancel(frame);
        frame=null;last=null;
        doc.removeEventListener("visibilitychange",syncFrame);
        if(media.removeEventListener)media.removeEventListener("change",motionPref);
        else if(media.removeListener)media.removeListener(motionPref);
        bubble.stop();
        atmosphere.stop();
      }
    };
  }
  return {project,routeMetrics,sample,phaseDestination,Track,create,seasonOf,weatherSlot,weatherRoll,selectWeather,clockAngles,atmosphereAt,createAtmosphere};
});
