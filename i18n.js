/* Centralized UI messages. Human/agent data is never passed through translation. */
const I18n=(()=>{
 const catalog=__I18N_CATALOG__;
 let locale='zh-TW';try{const saved=localStorage.getItem('tri-agent-room.locale');if(Object.hasOwn(catalog,saved))locale=saved}catch{}
 function text(key,args={}){const value=catalog[locale][key]??catalog['zh-TW'][key]??key;return value.replace(/\{([a-zA-Z][\w]*)\}/g,(match,k)=>Object.hasOwn(args,k)?String(args[k]):match)}
 function apply(root=document){document.documentElement.lang=locale;for(const n of root.querySelectorAll('[data-i18n]'))n.textContent=text(n.dataset.i18n);for(const attr of ['placeholder','title','aria-label','aria-description'])for(const n of root.querySelectorAll(`[data-i18n-${attr}]`))n.setAttribute(attr,text(n.getAttribute(`data-i18n-${attr}`)));for(const b of root.querySelectorAll('[data-locale]'))b.setAttribute('aria-pressed',String(b.dataset.locale===locale));for(const [id,name] of [['GPT','Dot (GPT)'],['Claude','Claude Duet'],['Grok','Grok Bot']])root.querySelector('#avatar-'+id)?.setAttribute('aria-label',text('avatar.label',{name}));}
 function set(next){if(!Object.hasOwn(catalog,next)||locale===next)return false;locale=next;try{localStorage.setItem('tri-agent-room.locale',next)}catch{}apply();return true}
 function date(value){try{return new Date(value).toLocaleString(locale==='en'?'en-GB':'zh-TW',{hour12:false})}catch{return value}}
 return {get locale(){return locale},t:text,apply,set,date};
})();
const t=(key,args)=>I18n.t(key,args);
