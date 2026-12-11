/* Fixed native renderer. Spec strings enter text nodes; no HTML/eval templates. */
(() => {
  'use strict';
  const spec = JSON.parse(document.getElementById('report-spec').textContent);
  const attachments = JSON.parse(document.getElementById('report-images').textContent);
  const land = JSON.parse(document.getElementById('report-land').textContent);
  const exports = JSON.parse(document.getElementById('report-exports').textContent);
  const evaluate = window.ClaspReportEvaluate;
  const state = Object.create(null);
  for (const control of spec.controls || []) state[control.id] = control.value;
  const COLORS = ['#5fafff','#79dfb7','#e7b86b','#b39af7','#ee8baa','#62d2db','#d4e086','#e3986b'];
  const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = String(text); if (className) node.className = className; return node; };
  const svg = (tag, attributes, text) => { const node = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [key,value] of Object.entries(attributes || {})) node.setAttribute(key,String(value)); if(text !== undefined) node.textContent=String(text); return node; };
  const formatted = (n, item = {}) => new Intl.NumberFormat('en-GB', { style:item.format==='currency'?'currency':item.format==='percent'?'percent':'decimal', ...(item.format==='currency'?{currency:item.currency}:{}), maximumFractionDigits:item.format==='percent'?1:2 }).format(n);
  const number = value => evaluate(value, state);
  const main = document.querySelector('main');
  const header = el('header');
  header.append(el('div','CLASP REPORT','eyebrow'),el('h1',spec.title));
  if(spec.subtitle) header.append(el('p',spec.subtitle,'subtitle'));
  if(spec.summary) header.append(el('p',spec.summary,'summary'));
  if(spec.illustrative) header.append(el('div','Illustrative data - not actual business figures.','illustrative'));
  const tools = el('nav',undefined,'toolbar'); tools.setAttribute('aria-label','Report downloads');
  const print = el('button','Print / Save PDF'); print.addEventListener('click',()=>window.print()); tools.append(print);
  for(const file of exports){ const a=el('a',file.label); a.href=file.file; a.download=file.file; tools.append(a); }
  const download = (name,content,mime) => { const url=URL.createObjectURL(new Blob([content],{type:mime})); const a=el('a'); a.href=url; a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000); };
  const htmlButton=el('button','Download HTML');htmlButton.addEventListener('click',()=>{const clone=document.documentElement.cloneNode(true);clone.querySelector('main').replaceChildren();const originals=document.querySelectorAll('script[nonce]');clone.querySelectorAll('script[nonce]').forEach((script,index)=>script.setAttribute('nonce',originals[index].nonce));download('overview.report.html','<!doctype html>'+clone.outerHTML,'text/html');});tools.append(htmlButton);
  const snapshotButton=el('button','Download current values'); snapshotButton.addEventListener('click',()=>{try{download('report-snapshot.json',JSON.stringify(window.__claspReportSnapshot(),null,2),'application/json');}catch(_){const message=el('p','Choose settings with valid calculations before downloading current values.','error');header.append(message);}});
  if(spec.controls?.length) tools.append(snapshotButton);
  header.append(tools,el('p','Saved exports use the report’s initial values. Print/PDF and current-value snapshots preserve the settings shown here.','download-note'));
  main.append(header);
  const updaters=[];let printing=false;let updateFrame=0;
  const embedded=window.parent!==window;
  const publishFrameState=()=>{if(embedded)window.parent.postMessage({type:'clasp.report.state',height:document.documentElement.scrollHeight,values:{...state}},'*');};
  const update = () => { for(const fn of updaters) fn(); publishFrameState(); };
  const scheduleUpdate=()=>{cancelAnimationFrame(updateFrame);updateFrame=requestAnimationFrame(update);};
  window.addEventListener('message',event=>{
    if(!embedded||event.source!==window.parent||event.data?.type!=='clasp.report.restore')return;
    const values=event.data.values;if(!values||typeof values!=='object')return;
    for(const c of spec.controls||[]){const value=values[c.id];if(typeof value!=='number'||!Number.isFinite(value)||value<c.min||value>c.max||(c.options&&!c.options.includes(value)))continue;
      if(!c.options&&Math.abs((value-c.min)/(c.step??1)-Math.round((value-c.min)/(c.step??1)))>1e-7)continue;state[c.id]=value;}
    update();
  });
  if(spec.controls?.length){
    const panel=el('section',undefined,'panel controls'); panel.append(el('h2','Explore scenarios')); const grid=el('div',undefined,'control-grid');
    for(const control of spec.controls){
      const wrap=el('div'); const label=el('label',undefined,'control-label'); label.htmlFor='control-'+control.id; const output=el('output'); output.htmlFor=label.htmlFor; label.append(el('span',control.label),output);
      const input=el(control.options?'select':'input'); input.id=label.htmlFor; input.dataset.control=control.id;
      if(control.options){ for(const value of control.options){const option=el('option',formatted(value,control)); option.value=String(value); input.append(option);} } else{input.type='range'; input.min=control.min; input.max=control.max; input.step=control.step??1;}
      input.value=String(control.value); const refresh=()=>{output.textContent=formatted(state[control.id],control);}; refresh();
      input.addEventListener('input',()=>{const n=Number(input.value); if(Number.isFinite(n)){state[control.id]=n;refresh();publishFrameState();scheduleUpdate();}});
      updaters.push(()=>{input.value=String(state[control.id]); refresh();}); wrap.append(label,input); grid.append(wrap);
    }
    const reset=el('button','Reset values','control-reset'); reset.addEventListener('click',()=>{for(const c of spec.controls)state[c.id]=c.value;update();});panel.append(grid,reset);main.append(panel);
  }
  const panels=el('div',undefined,'panels'); main.append(panels);
  const table = (columns,rows) => {
    const wrap=el('div',undefined,'table-wrap');const t=el('table');const head=el('thead');const tr=el('tr');for(const col of columns){const th=el('th',col);th.scope='col';tr.append(th);}head.append(tr);const body=el('tbody');for(const row of rows){const r=el('tr');row.forEach(cell=>r.append(el('td',cell??'')));body.append(r);}t.append(head,body);wrap.append(t);return wrap;
  };
  const describePoint = (node,text,tooltip) => {node.setAttribute('tabindex','0');node.setAttribute('role','img');node.setAttribute('aria-label',text);node.append(svg('title',{},text));node.addEventListener('mouseenter',()=>{tooltip.textContent=text;});node.addEventListener('focus',()=>{tooltip.textContent=text;});};
  function formattedText(text){
    const root=el('div',undefined,'text-body');const inline=(parent,line)=>{const parts=line.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g);for(const part of parts){if(part.startsWith('**')&&part.endsWith('**'))parent.append(el('strong',part.slice(2,-2)));else if(part.startsWith('`')&&part.endsWith('`'))parent.append(el('code',part.slice(1,-1)));else if(part.startsWith('*')&&part.endsWith('*'))parent.append(el('em',part.slice(1,-1)));else parent.append(document.createTextNode(part));}};
    let list=null;for(const line of text.split('\n')){const bullet=/^\s*(?:[-*]|\d+\.)\s+(.+)$/.exec(line);if(bullet){if(!list){list=el(/^\s*\d/.test(line)?'ol':'ul');root.append(list);}const item=el('li');inline(item,bullet[1]);list.append(item);continue;}list=null;if(!line.trim())continue;const heading=/^(#{1,4})\s+(.+)$/.exec(line);const node=el(heading?'h'+Math.min(4,heading[1].length+2):line.startsWith('> ')?'blockquote':'p');inline(node,heading?heading[2]:line.startsWith('> ')?line.slice(2):line);root.append(node);}return root;
  }
  function chart(section,host){
    const wrap=el('div',undefined,'chart'); const legend=el('div',undefined,'legend');const hint=el('div','Hover or focus a point to inspect its value.','tooltip');const detail=el('details');detail.append(el('summary','View chart data'));host.append(wrap,legend,hint,detail);
    const draw=()=>{
      wrap.replaceChildren();legend.replaceChildren(); while(detail.children.length>1)detail.lastChild.remove();
      let series;
      try{series=section.series.map(s=>({name:s.name,values:s.values.map(number)}));}catch(err){wrap.append(el('p',err.message,'error'));return;}
      const w=printing?660:Math.max(280,host.clientWidth-48||800),h=300;const root=svg('svg',{viewBox:`0 0 ${w} ${h}`,role:'img','aria-label':section.title});wrap.append(root);
      if(section.chartType==='donut'){
        const sum=series[0].values.reduce((a,b)=>a+b,0); const cx=w/2,cy=137,r=100;let angle=-Math.PI/2;
        if(sum<=0){root.append(svg('text',{x:cx,y:cy,'text-anchor':'middle'},'No positive values'));}
        else series[0].values.forEach((value,i)=>{if(value<=0)return; const next=angle+value/sum*Math.PI*2;const color=COLORS[i%COLORS.length];let node;if(value===sum){node=svg('circle',{cx,cy,r,fill:color});}else{node=svg('path',{d:`M ${cx} ${cy} L ${cx+r*Math.cos(angle)} ${cy+r*Math.sin(angle)} A ${r} ${r} 0 ${next-angle>Math.PI?1:0} 1 ${cx+r*Math.cos(next)} ${cy+r*Math.sin(next)} Z`,fill:color});} describePoint(node,`${section.labels[i]}: ${formatted(value,section)}`,hint);root.append(node);angle=next;});
        root.append(svg('circle',{cx,cy,r:62,fill:'var(--panel)'}),svg('text',{x:cx,y:cy+5,'text-anchor':'middle','font-size':19},formatted(sum,section)));
        section.labels.forEach((label,i)=>{const span=el('span',`${label}: ${formatted(series[0].values[i],section)}`);const swatch=el('i',undefined,'swatch');swatch.style.background=COLORS[i%COLORS.length];span.prepend(swatch);legend.append(span);});
      }else{
        const all=series.flatMap(s=>s.values);let lo=Math.min(0,...all),hi=Math.max(0,...all);if(lo===hi)hi=lo+1;const left=Math.min(85,w*.24),right=14,top=15,bottom=42;const pw=w-left-right,ph=h-top-bottom;const y=n=>top+(hi-n)/(hi-lo)*ph;
        const xs=section.chartType==='scatter'&&section.xValues?section.xValues:section.labels.map((_,i)=>i);let xmin=Math.min(...xs),xmax=Math.max(...xs);if(xmin===xmax)xmax=xmin+1;const x=i=>section.chartType==='bar'?left+(i+.5)/section.labels.length*pw:section.labels.length===1?left+pw/2:left+(xs[i]-xmin)/(xmax-xmin)*pw;
        for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4,yy=y(v);root.append(svg('line',{x1:left,x2:w-right,y1:yy,y2:yy,stroke:'var(--grid)','stroke-dasharray':'3 5'}),svg('text',{x:left-8,y:yy+4,'text-anchor':'end','font-size':printing?13:11},new Intl.NumberFormat('en-GB',{notation:'compact',maximumFractionDigits:1,...(section.format==='currency'?{style:'currency',currency:section.currency}:section.format==='percent'?{style:'percent'}:{})}).format(v)));}
        const stride=Math.max(1,Math.ceil(section.labels.length/Math.max(2,Math.floor(pw/70))));section.labels.forEach((label,i)=>{if(i%stride===0||i===section.labels.length-1)root.append(svg('text',{x:x(i),y:h-15,'text-anchor':section.chartType==='bar'?'middle':i===0?'start':i===section.labels.length-1?'end':'middle','font-size':printing?13:11},label.length>15?label.slice(0,13)+'…':label));});
        series.forEach((s,j)=>{
          const color=COLORS[j%COLORS.length];const span=el('span',s.name);const swatch=el('i',undefined,'swatch');swatch.style.background=color;span.prepend(swatch);legend.append(span);
          if(section.chartType!=='scatter'&&section.chartType!=='bar'){
            const path=s.values.map((v,i)=>`${i?'L':'M'} ${x(i)} ${y(v)}`).join(' ');
            if(section.chartType==='area')root.append(svg('path',{d:`${path} L ${x(s.values.length-1)} ${y(0)} L ${x(0)} ${y(0)} Z`,fill:color,'fill-opacity':.14}));
            root.append(svg('path',{d:path,fill:'none',stroke:color,'stroke-width':2.5}));
          }
          s.values.forEach((value,i)=>{let node;if(section.chartType==='bar'){const band=pw/Math.max(1,section.labels.length),bw=Math.max(1,band*.7/series.length);const xx=left+i*band+j*bw+band*.15;node=svg('rect',{x:xx,y:Math.min(y(value),y(0)),width:bw,height:Math.max(1,Math.abs(y(value)-y(0))),fill:color,rx:2});}else node=svg('circle',{cx:x(i),cy:y(value),r:section.chartType==='scatter'?5:3.5,fill:color,stroke:'var(--panel)','stroke-width':1.5});describePoint(node,`${section.labels[i]} · ${s.name}: ${formatted(value,section)}`,hint);root.append(node);});
        });
      }
      detail.append(table(['Label',...series.map(s=>s.name)],section.labels.map((label,i)=>[label,...series.map(s=>formatted(s.values[i],section))])));
    };
    updaters.push(draw);draw();
  }
  function diagram(section,host){
    const holder=el('div');host.append(holder);const draw=()=>{holder.replaceChildren();
    const wrap=el('div',undefined,'diagram');const width=printing?660:Math.max(280,host.clientWidth-48);const cols=width<600?1:Math.min(3,section.nodes.length);const rows=Math.ceil(section.nodes.length/cols);const cw=width/cols,ch=115;const root=svg('svg',{viewBox:`0 0 ${width} ${rows*ch+10}`,role:'img','aria-label':section.title});
    const defs=svg('defs');const marker=svg('marker',{id:'arrow-'+host.dataset.section,viewBox:'0 0 10 10',refX:9,refY:5,markerWidth:6,markerHeight:6,orient:'auto-start-reverse'});marker.append(svg('path',{d:'M 0 0 L 10 5 L 0 10 z',fill:'var(--accent)'}));defs.append(marker);root.append(defs);
    const points=new Map(section.nodes.map((node,i)=>[node.id,{x:(i%cols)*cw+cw/2,y:Math.floor(i/cols)*ch+45}]));
    for(const edge of section.edges){const a=points.get(edge.from),b=points.get(edge.to);const dx=b.x-a.x,dy=b.y-a.y;if(!dx&&!dy){root.append(svg('path',{d:`M ${a.x+cw*.4} ${a.y} C ${a.x+cw*.47} ${a.y} ${a.x+cw*.47} ${a.y-30} ${a.x+cw*.3} ${a.y-30}`,fill:'none',stroke:'var(--accent)','stroke-width':1.5,'marker-end':`url(#${marker.id})`}));}else{const t=Math.min(dx?cw*.4/Math.abs(dx):Infinity,dy?30/Math.abs(dy):Infinity);root.append(svg('line',{x1:a.x+dx*t,y1:a.y+dy*t,x2:b.x-dx*t,y2:b.y-dy*t,stroke:'var(--accent)','stroke-width':1.5,'marker-end':`url(#${marker.id})`}));}if(edge.label)root.append(svg('text',{x:(a.x+b.x)/2,y:(a.y+b.y)/2+15,'text-anchor':'middle','font-size':10},edge.label));}
    const hint=el('div','Select a node to see its details.','tooltip');
    for(const node of section.nodes){const p=points.get(node.id);const g=svg('g',{});g.append(svg('rect',{x:p.x-cw*.4,y:p.y-30,width:cw*.8,height:60,rx:8,fill:'var(--bg)',stroke:'var(--border)'}));const words=node.label.match(/.{1,24}(?:\s|$)|.{1,24}/g)||[node.label];words.slice(0,3).forEach((line,i)=>g.append(svg('text',{x:p.x,y:p.y-8+i*16,'text-anchor':'middle','font-size':12},line.trim())));describePoint(g,node.label+(node.description?' — '+node.description:''),hint);g.addEventListener('click',()=>{hint.textContent=node.description||node.label;});root.append(g);}
    wrap.append(root);holder.append(wrap,hint);};updaters.push(draw);draw();
  }
  function map(section,host){
    const wrap=el('div',undefined,'map');const w=900,h=450;const root=svg('svg',{viewBox:`0 0 ${w} ${h}`,role:'img','aria-label':section.title});const group=svg('g',{});root.append(group);const xy=(lon,lat)=>[(lon+180)/360*w,(90-lat)/180*h];
    for(let lon=-180;lon<=180;lon+=30){const x=xy(lon,0)[0];group.append(svg('line',{x1:x,x2:x,y1:0,y2:h,stroke:'var(--grid)','stroke-width':.7}));}for(let lat=-90;lat<=90;lat+=30){const y=xy(0,lat)[1];group.append(svg('line',{x1:0,x2:w,y1:y,y2:y,stroke:'var(--grid)','stroke-width':.7}));}
    for(const feature of land.features||[]){const polygons=feature.geometry.type==='Polygon'?[feature.geometry.coordinates]:feature.geometry.coordinates;for(const polygon of polygons){const d=polygon.map(ring=>ring.map((coord,i)=>{const p=xy(coord[0],coord[1]);return(i?'L':'M')+p[0].toFixed(2)+' '+p[1].toFixed(2);}).join(' ')+' Z').join(' ');group.append(svg('path',{d,fill:'var(--border)',stroke:'var(--muted)','stroke-width':.3,'fill-rule':'evenodd'}));}}
    const hint=el('div','Focus or hover a location to inspect it.','tooltip');
    for(const point of section.points){const p=xy(point.lon,point.lat);const circle=svg('circle',{cx:p[0],cy:p[1],r:5,fill:COLORS[0],stroke:'var(--panel)','stroke-width':1.3});describePoint(circle,point.label+(point.description?' · '+point.description:''),hint);circle.addEventListener('click',()=>{hint.textContent=point.label+(point.description?' · '+point.description:'');});group.append(circle);}
    let zoom=1,tx=0,ty=0;const transform=()=>group.setAttribute('transform',`translate(${w/2+tx},${h/2+ty}) scale(${zoom}) translate(${-w/2},${-h/2})`);const controls=el('div',undefined,'map-controls');for(const [label,fn] of [['Zoom in',()=>{zoom=Math.min(8,zoom*1.5);transform();}],['Zoom out',()=>{zoom=Math.max(1,zoom/1.5);transform();}],['Reset map',()=>{zoom=1;tx=ty=0;transform();}]]){const button=el('button',label);button.addEventListener('click',fn);controls.append(button);}
    let drag=null;root.addEventListener('pointerdown',event=>{drag={x:event.clientX,y:event.clientY,tx,ty};root.setPointerCapture(event.pointerId);});root.addEventListener('pointermove',event=>{if(!drag)return;const ratio=w/root.getBoundingClientRect().width;tx=drag.tx+(event.clientX-drag.x)*ratio;ty=drag.ty+(event.clientY-drag.y)*ratio;transform();});root.addEventListener('pointerup',()=>{drag=null;});
    root.setAttribute('tabindex','0');root.addEventListener('keydown',event=>{if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key))return;event.preventDefault();tx+=event.key==='ArrowLeft'?30:event.key==='ArrowRight'?-30:0;ty+=event.key==='ArrowUp'?30:event.key==='ArrowDown'?-30:0;transform();});wrap.append(root);host.append(wrap,controls,hint,el('p',section.points.map(p=>p.label+` (${p.lat}, ${p.lon})`).join(' · '),'note'),el('p','Map background: Natural Earth (public domain).','source'));
  }
  spec.sections.forEach((section,index)=>{
    const panel=el('section',undefined,'panel');panel.dataset.type=section.type;panel.dataset.section=String(index);if(section.span)panel.dataset.span=section.span;panel.append(el('h2',section.title));if(section.description)panel.append(el('p',section.description,'description'));
    panels.append(panel);
    if(section.type==='text')panel.append(formattedText(section.text));
    if(section.type==='metrics'){
      const grid=el('div',undefined,'metrics');for(const metric of section.metrics){const card=el('div',undefined,'metric');const value=el('output',undefined,'metric-value');card.append(el('div',metric.label,'metric-label'),value);if(metric.change)card.append(el('div',metric.change,'metric-change'+(/^\s*-/.test(metric.change)?' negative':'')));if(metric.note)card.append(el('p',metric.note,'note'));const refresh=()=>{try{value.textContent=formatted(number(metric.value),metric);value.dataset.valid='true';}catch(err){value.textContent='Not defined at these settings';value.dataset.valid='false';}};updaters.push(refresh);refresh();grid.append(card);}panel.append(grid);
    }
    if(section.type==='chart')chart(section,panel);
    if(section.type==='table'){
      const search=el('input');search.type='search';search.placeholder='Filter rows';search.setAttribute('aria-label','Filter '+section.title);search.style.cssText='width:100%;padding:9px;margin:8px 0 12px;background:var(--bg);color:var(--ink);border:1px solid var(--border);border-radius:6px';const content=el('div');const draw=()=>{const query=search.value.toLowerCase();content.replaceChildren(table(section.columns,section.rows.filter(row=>row.some(cell=>String(cell??'').toLowerCase().includes(query)))));};search.addEventListener('input',draw);panel.append(search,content);draw();
    }
    if(section.type==='diagram')diagram(section,panel);
    if(section.type==='map')map(section,panel);
    if(section.type==='image'){const image=el('img');image.className='report-image';image.alt=section.alt;image.src=attachments[index];panel.append(image);}
    if(section.source)panel.append(el('p',section.source,'source'));
  });
  if(spec.sources?.length){const sources=el('section',undefined,'sources');sources.append(el('h2','Sources and notes'));const list=el('ol');for(const source of spec.sources){const item=el('li');if(source.url){const a=el('a',source.title);a.href=source.url;a.target='_blank';a.rel='noopener noreferrer';item.append(a);}else item.append(el('span',source.title));if(source.note)item.append(el('span',' - '+source.note));list.append(item);}sources.append(list);main.append(sources);}
  main.append(el('footer','CLASP native report · Saved exports are a snapshot; the HTML remains interactive.'));
  let resize=0;window.addEventListener('resize',()=>{cancelAnimationFrame(resize);resize=requestAnimationFrame(update);});
  window.addEventListener('beforeprint',()=>{cancelAnimationFrame(updateFrame);printing=true;update();});
  window.addEventListener('afterprint',()=>{printing=false;update();});
  window.__claspReportSnapshot=()=>({...spec,controls:(spec.controls||[]).map(c=>({...c,value:state[c.id]})),sections:spec.sections.map(s=>({...s,...(s.metrics?{metrics:s.metrics.map(m=>({...m,value:number(m.value)}))}:{}),...(s.series?{series:s.series.map(series=>({...series,values:series.values.map(number)}))}:{})}))});
  Promise.all(Array.from(document.images).map(image=>image.decode().catch(()=>{}))).then(()=>{window.__claspReportReady=true;publishFrameState();});
})();
