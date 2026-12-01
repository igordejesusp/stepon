// StepOn: service worker simples. Rede primeiro (o app sempre pega a versão nova quando há internet) e cópia guardada quando a rede falha ou demora.
const CACHE='stepon-v1',ARQ=['./','index.html','manifest.json','icon-192.png','icon-512.png','apple-touch-icon.png','avatar.svg','logo.png','termos.html','privacidade.html'];
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(CACHE).then(c=>Promise.all(ARQ.map(u=>c.add(u).catch(()=>{})))))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET')return;const u=new URL(r.url);if(u.origin!==location.origin)return;
  if(u.searchParams.has('chk'))return; // a checagem de versão do app vai sempre direto à rede
  e.respondWith((async()=>{
    const c=await caches.open(CACHE),nav=r.mode==='navigate'&&(u.pathname.endsWith('/')||u.pathname.endsWith('index.html'));
    try{
      const ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),nav?4500:8000);
      const res=await fetch(r,{signal:ctl.signal});clearTimeout(t);
      if(res&&res.ok)c.put(nav?'index.html':r,res.clone()).catch(()=>{});
      return res;
    }catch(err){
      const hit=(nav?await c.match('index.html'):null)||await c.match(r,{ignoreSearch:true});
      if(hit)return hit;throw err;
    }
  })())});
