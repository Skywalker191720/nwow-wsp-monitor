/* NWOW WSP Monitor v2.0.56 Beta — dependency-free, touch-safe offline map with 360 rotation */
(() => {
  'use strict';
  const TILE = 256, TILE_CACHE = 'nwow-wsp-map-tiles-v1';
  const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
  const normDeg = d => ((Number(d) || 0) % 360 + 360) % 360;
  const mercY = lat => (1 - Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2;
  const world = (lat,lon,z) => ({x:(lon+180)/360*Math.pow(2,z)*TILE,y:mercY(clamp(lat,-85.0511,85.0511))*Math.pow(2,z)*TILE});
  const geo = (x,y,z) => {
    const n=Math.pow(2,z), lon=x/(TILE*n)*360-180;
    const lat=Math.atan(Math.sinh(Math.PI*(1-2*y/(TILE*n))))*180/Math.PI;
    return {lat,lon};
  };

  class OfflineMap {
    constructor(el, opts={}) {
      this.canvas=el; this.ctx=el.getContext('2d',{alpha:false}); this.box=el.parentElement;
      this.center={lat:opts.lat||14.2118,lon:opts.lon||121.1653}; this.zoom=15;
      this.heading=0; this.headingKnown=false; this.autoRotate=true;
      this.track=[]; this.route=[]; this.waypoints=[];
      this.follow=true; this.drag=null; this.pointers=new Map(); this.images=new Map(); this.pending=new Set();
      this.onTap=opts.onTap||(()=>{}); this.onRotateChange=opts.onRotateChange||(()=>{});
      this.status=document.getElementById('mapOfflineStatus');
      this.resizeObserver=typeof ResizeObserver!=='undefined'?new ResizeObserver(()=>this.resize()):null;
      if(this.resizeObserver)this.resizeObserver.observe(this.box);
      this.bind(); this.resize(); this.draw();
    }
    invalidateSize(){ this.resize(); }
    resize(){
      if(!this.box||!this.canvas)return;
      const r=this.box.getBoundingClientRect(), d=Math.min(devicePixelRatio||1,2);
      this.canvas.width=Math.max(1,Math.round((r.width||360)*d));
      this.canvas.height=Math.max(1,Math.round((r.height||280)*d));
      this.dpr=d; this.draw();
    }
    rotateScreenToWorldDelta(dx, dy){
      if(!this.autoRotate || !this.headingKnown) return {dx, dy};
      const rad = (this.heading * Math.PI) / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      return { dx: dx * cos - dy * sin, dy: dx * sin + dy * cos };
    }
    screenOffsetToWorldOffset(sx, sy){
      if(!this.autoRotate || !this.headingKnown) return {dx: sx, dy: sy};
      const rad = -(this.heading * Math.PI) / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      return { dx: sx * cos - sy * sin, dy: sx * sin + sy * cos };
    }
    bind(){
      this.canvas.addEventListener('pointerdown',e=>{
        try{this.canvas.setPointerCapture(e.pointerId);}catch(_){}
        this.pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
        this.drag={x:e.clientX,y:e.clientY,moved:false,center:{...this.center},zoom:this.zoom};
      });
      this.canvas.addEventListener('pointermove',e=>{
        if(!this.pointers.has(e.pointerId))return;
        const p=this.pointers.get(e.pointerId); p.x=e.clientX; p.y=e.clientY;
        if(this.pointers.size>=2){
          const a=[...this.pointers.values()];
          const dist=Math.hypot(a[0].x-a[1].x,a[0].y-a[1].y);
          if(this.pinchDist){
            const dz=Math.log2(Math.max(1,dist)/Math.max(1,this.pinchDist));
            this.zoom=clamp(this.pinchZoom+dz,3,19);
            this.draw();
          } else {
            this.pinchDist=dist; this.pinchZoom=this.zoom;
          }
          return;
        }
        if(this.drag){
          const dx=e.clientX-this.drag.x, dy=e.clientY-this.drag.y;
          if(Math.abs(dx)+Math.abs(dy)>4)this.drag.moved=true;
          if(this.drag.moved){
            const rotDelta=this.rotateScreenToWorldDelta(dx, dy);
            const c=world(this.drag.center.lat,this.drag.center.lon,this.zoom);
            const d=this.dpr||1;
            const g=geo(c.x-rotDelta.dx*d,c.y-rotDelta.dy*d,this.zoom);
            this.center=g; this.follow=false; this.draw();
          }
        }
      });
      const end=e=>{
        const was=this.drag&&this.drag.moved;
        this.pointers.delete(e.pointerId);
        if(this.pointers.size<2)this.pinchDist=null;
        if(this.pointers.size===0){
          if(!was&&this.drag){
            const r=this.canvas.getBoundingClientRect();
            const p=world(this.center.lat,this.center.lon,this.zoom);
            const d=this.dpr||1;
            const rawX=(e.clientX-r.left-r.width/2)*d;
            const rawY=(e.clientY-r.top-r.height/2)*d;
            const wOff=this.screenOffsetToWorldOffset(rawX, rawY);
            const q=geo(p.x+wOff.dx,p.y+wOff.dy,this.zoom);
            this.onTap(q.lat,q.lon);
          }
          this.drag=null;
        }
      };
      this.canvas.addEventListener('pointerup',end);
      this.canvas.addEventListener('pointercancel',end);
      this.canvas.addEventListener('wheel',e=>{
        e.preventDefault();
        this.zoom=clamp(this.zoom+(e.deltaY<0?0.5:-0.5),3,19);
        this.draw();
      },{passive:false});
    }
    zoomIn(step=0.75){ this.zoom=clamp(this.zoom+step,3,19); this.draw(); return this.zoom; }
    zoomOut(step=0.75){ this.zoom=clamp(this.zoom-step,3,19); this.draw(); return this.zoom; }
    setRotation(deg, manual=true){
      this.heading=normDeg(deg);
      this.headingKnown=true;
      if(manual) this.autoRotate=false;
      this.onRotateChange(this.heading);
      this.draw();
    }
    rotateBy(deltaDeg){
      this.setRotation(this.heading + deltaDeg, true);
    }
    setAutoRotate(enabled){
      this.autoRotate=Boolean(enabled);
      this.draw();
    }
    setPosition(lat,lon,heading,speed){
      if(!Number.isFinite(lat)||!Number.isFinite(lon))return;
      this.position={lat,lon};
      if(Number.isFinite(heading)&&heading>=0){
        this.heading=normDeg(heading);
        this.headingKnown=true;
        this.onRotateChange(this.heading);
      }
      if(this.follow)this.center={lat,lon};
      this.draw();
    }
    setHeading(deg){
      if(Number.isFinite(deg)){
        this.heading=normDeg(deg);
        this.headingKnown=true;
        this.onRotateChange(this.heading);
        this.draw();
      }
    }
    setTrack(points){this.track=(points||[]).slice(-4000);this.draw();}
    setRoute(points){this.route=(points||[]).slice(0,10000);this.draw();}
    setWaypoints(points){this.waypoints=(points||[]).slice(0,25);this.draw();}
    panTo(lat,lon,z){this.center={lat,lon};this.follow=true;if(z)this.zoom=z;this.draw();}
    tileUrl(z,x,y){
      const zi=clamp(Math.round(z),3,19);
      const n=2**zi; x=((x%n)+n)%n;
      if(y<0||y>=n)return null;
      return `https://a.tile.openstreetmap.org/${zi}/${x}/${y}.png`;
    }
    loadTile(url){
      if(this.images.has(url)||this.pending.has(url))return;
      this.pending.add(url);
      const im=new Image(); im.crossOrigin='anonymous';
      im.onload=()=>{this.images.set(url,im);this.pending.delete(url);if(this.images.size>240){const k=this.images.keys().next().value;this.images.delete(k);}this.draw();};
      im.onerror=()=>this.pending.delete(url);
      const match=url.match(/\/(\d+)\/(\d+)\/(\d+)\.png$/);
      if(match){this.readOfflineTile(+match[1],+match[2],+match[3]).then(blob=>{if(blob){im.src=URL.createObjectURL(blob);}else im.src=url;});}
      else im.src=url;
    }
    draw(){
      if(!this.ctx||!this.canvas.width)return;
      const c=this.ctx, d=this.dpr||1, w=this.canvas.width/d, h=this.canvas.height/d;
      c.setTransform(d,0,0,d,0,0);
      c.fillStyle='#e8edf1'; c.fillRect(0,0,w,h);

      const scale = Math.pow(2, this.zoom - Math.round(this.zoom));
      const zTile = clamp(Math.round(this.zoom), 3, 19);
      const centerW = world(this.center.lat, this.center.lon, zTile);
      const spanDiag = Math.hypot(w * d, h * d) / Math.max(0.25, scale);
      const left = centerW.x - spanDiag / 2;
      const top = centerW.y - spanDiag / 2;

      c.save();
      c.translate(w / 2, h / 2);
      if (this.autoRotate && this.headingKnown) {
        c.rotate((-this.heading * Math.PI) / 180);
      }
      c.scale(scale, scale);
      c.translate(-spanDiag / (2 * d), -spanDiag / (2 * d));

      const tx0=Math.floor(left/TILE), ty0=Math.floor(top/TILE);
      const tx1=Math.floor((left+spanDiag)/TILE), ty1=Math.floor((top+spanDiag)/TILE);
      for(let x=tx0;x<=tx1;x++){
        for(let y=ty0;y<=ty1;y++){
          const url=this.tileUrl(zTile,x,y);
          if(!url)continue;
          const sx=x*TILE-left, sy=y*TILE-top;
          const im=this.images.get(url);
          if(im)c.drawImage(im,sx/d,sy/d,TILE/d,TILE/d);
          else{c.fillStyle='#e7ecef';c.fillRect(sx/d,sy/d,TILE/d,TILE/d);this.loadTile(url);}
        }
      }

      const xy=pt=>{
        const q=world(pt[0]??pt.lat,pt[1]??pt.lon,zTile);
        return [(q.x-left)/d,(q.y-top)/d];
      };
      const line=(pts,color,width)=>{
        if(!pts||pts.length<2)return;
        c.beginPath();
        pts.forEach((p,i)=>{const q=xy(p);i?c.lineTo(q[0],q[1]):c.moveTo(q[0],q[1]);});
        c.strokeStyle=color;c.lineWidth=width;c.lineCap='round';c.lineJoin='round';c.stroke();
      };
      line(this.route,'#fff',9);
      line(this.route,'#4285f4',5);
      line(this.track,'#13a66b',4);

      this.waypoints.forEach((p,i)=>{
        const q=xy(p);
        c.beginPath();c.arc(q[0],q[1],7,0,Math.PI*2);
        c.fillStyle=i===this.waypoints.length-1?'#ea4335':'#4285f4';
        c.fill();c.strokeStyle='#fff';c.lineWidth=2;c.stroke();
      });

      if(this.position){
        const q=xy(this.position);
        const relAng=((this.heading - (this.autoRotate && this.headingKnown ? this.heading : 0)) - 90)*Math.PI/180;
        c.save();c.translate(q[0],q[1]);
        if(this.headingKnown){
          c.beginPath();c.moveTo(0,0);c.arc(0,0,36,relAng-.34,relAng+.34);c.closePath();
          c.fillStyle='rgba(66,133,244,.24)';c.fill();
        }
        c.beginPath();c.arc(0,0,9,0,Math.PI*2);
        c.fillStyle='#4285f4';c.fill();c.lineWidth=3;c.strokeStyle='#fff';c.stroke();
        c.restore();
      }
      c.restore();

      if(this.status){
        const rotTxt = this.headingKnown ? `${Math.round(this.heading)}°` : '0°';
        const zTxt = `z${this.zoom.toFixed(1)}`;
        this.status.textContent = `${zTxt} • Heading ${rotTxt} • ${this.images.size ? 'Tiles ready' : 'GPS active offline'}`;
      }
    }
    async openTileDb(){
      return new Promise((resolve,reject)=>{
        const req=indexedDB.open('nwow-wsp-offline-map',1);
        req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains('tiles'))req.result.createObjectStore('tiles');};
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
      });
    }
    async importTileFiles(files){
      const db=await this.openTileDb();let saved=0;
      for(const file of files){
        const path=(file.webkitRelativePath||file.name).replace(/\\/g,'/');
        const match=path.match(/(?:^|\/)(\d{1,2})\/(\d+)\/(\d+)\.(png|jpe?g|webp)$/i);
        if(!match)continue;
        const key=`${+match[1]}/${+match[2]}/${+match[3]}`;
        await new Promise((resolve,reject)=>{const tx=db.transaction('tiles','readwrite');tx.objectStore('tiles').put(file,key);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});
        saved++;
      }
      db.close();this.images.clear();this.draw();return saved;
    }
    async readOfflineTile(z,x,y){
      try{const db=await this.openTileDb();const key=`${z}/${x}/${y}`;const blob=await new Promise((resolve,reject)=>{const tx=db.transaction('tiles','readonly');const r=tx.objectStore('tiles').get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});db.close();return blob||null;}catch(_){return null;}
    }
    async cacheArea(){
      if(!('caches'in window))throw new Error('Browser cache unavailable');
      const cache=await caches.open(TILE_CACHE);const urls=new Set(),z0=Math.round(this.zoom);
      const centers=[this.center,...this.route.filter((_,i)=>i%Math.max(1,Math.ceil(this.route.length/12))===0).map(p=>({lat:p[0],lon:p[1]}))];
      for(const z of [z0-1,z0,z0+1].map(v=>clamp(v,3,19)))for(const pt of centers){const p=world(pt.lat,pt.lon,z),cx=Math.floor(p.x/TILE),cy=Math.floor(p.y/TILE);for(let dx=-2;dx<=2;dx++)for(let dy=-2;dy<=2;dy++){const u=this.tileUrl(z,cx+dx,cy+dy);if(u)urls.add(u);}}
      const list=[...urls].slice(0,420);let done=0;
      for(const url of list){try{if(await cache.match(url)){done++;continue;}const r=await fetch(url,{mode:'cors'});if(r.ok){await cache.put(url,r.clone());done++;}}catch(_){}}
      return {done,total:list.length};
    }
  }
  window.OfflineMapEngine=OfflineMap;
})();
