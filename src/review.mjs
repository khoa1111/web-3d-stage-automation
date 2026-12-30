export function mediaStatus(image) {
  if (image == null) return 'missing';

  if ('videoWidth' in image) {
    if (image._isLive) return 'live';
    if (image.error) return 'error';
    if (image.readyState >= 2 && image.videoWidth > 0 && image.videoHeight > 0) return 'ready';
    return 'loading';
  }

  if ('naturalWidth' in image) {
    if (image.naturalWidth > 0 && image.naturalHeight > 0) return 'ready';
    if (image.complete) return 'error';
    return 'loading';
  }

  if (image.width > 0 && image.height > 0) return 'ready';
  return 'loading';
}

export function mountReview(editor,ledManager,undo,viewer) {
  const bar=document.querySelector('.statusbar');
  const controls=document.getElementById('video-controls');
  const dock=document.createElement('div');
  dock.className='review-dock';
  bar.before(dock);
  const tools=document.createElement('div');
  tools.className='review-tools';
  bar.prepend(tools);
  const vi=()=>document.documentElement.lang!=='en';
  const button=(name,action)=>{
    const b=document.createElement('button');
    b.type='button'; b.textContent=name; b.onclick=action;
    tools.append(b); return b;
  };
  const resize=()=>window.dispatchEvent(new Event('resize'));
  const focus=button('Focus',()=>{
    focus.setAttribute('aria-pressed',String(document.body.classList.toggle('review-focus')));
    resize();
  });
  focus.setAttribute('aria-pressed','false');
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.defaultPrevented&&!document.querySelector('dialog[open]')&&
      document.body.classList.contains('review-focus'))focus.click();
  });
  const anchor=document.createComment('compact transport');
  controls.before(anchor);
  const isolate=button(vi()?'Chỉ LED':'LED only',()=>viewer.setLedOnly(!viewer.ledOnly));
  isolate.title=vi()?'Chỉ xem LED đã gán media trong 3D':'Show mapped LEDs only in 3D';
  viewer.addEventListener('led-preview',({detail})=>{
    isolate.hidden=!detail.available;
    isolate.setAttribute('aria-pressed',String(detail.active));
  });
  viewer.setLedOnly(false);
  const timeline=button('Timeline',()=>{
    const expanded=!dock.contains(controls);
    if(expanded)dock.append(controls);else anchor.after(controls);
    timeline.setAttribute('aria-pressed',String(expanded));
    resize();
  });
  timeline.setAttribute('aria-pressed','false');
  document.getElementById('vid-seek').setAttribute('aria-label','Timeline');
  function update(){
    timeline.hidden=controls.classList.contains('hidden') ||
      document.getElementById('vid-seek').classList.contains('hidden');
    if(timeline.hidden&&dock.contains(controls))timeline.click();
  }
  const watch=new MutationObserver(update);
  for(const el of [controls,document.getElementById('vid-seek')])watch.observe(el,{attributes:true,attributeFilter:['class']});
  update();
  button('Mapping',async()=>{const {openLayout}=await import('./layout.mjs');openLayout(ledManager,undo);});
  button('Preflight',()=>{
    const dialog=document.createElement('dialog');
    dialog.className='map-batch review-media';
    dialog.setAttribute('aria-labelledby','check-title');
    const labels=vi()?{missing:'Thiếu nguồn',live:'Live · không lưu được',error:'Lỗi nguồn',loading:'Đang tải',ready:'Sẵn sàng'}:
      {missing:'Missing media',live:'Live · cannot package',error:'Media error',loading:'Loading',ready:'Ready'};
    dialog.innerHTML='<h2 id="check-title"></h2><p role="status"></p><ul></ul><footer><button></button><button class="btn-primary"></button></footer>';
    dialog.querySelector('h2').textContent=vi()?'Preflight · Nguồn LED':'Preflight · LED media';
    const audio=document.createElement('select');
    audio.setAttribute('aria-label',vi()?'Nguồn âm thanh':'Audio source');
    const label=document.createElement('label');
    label.append(vi()?'Nguồn âm thanh':'Audio source',audio);
    dialog.querySelector('footer').before(label);
    function check(){
      const list=dialog.querySelector('ul');
      list.replaceChildren();
      const groups=ledManager.listGroups(), states=editor.getGroupsMap();
      const sources=groups.filter(key=>states.get(key)?.image instanceof HTMLVideoElement);
      label.style.display=sources.length?'flex':'none';
      audio.replaceChildren(new Option(vi()?'Tắt tất cả':'Mute all','off'));
      const enabled=sources.filter(key=>states.get(key).audioOn);
      if(enabled.length>1)audio.add(new Option(vi()?'Nhiều nguồn':'Multiple sources','mixed'));
      sources.forEach((key,i)=>audio.add(new Option(key||(vi()?'Chưa nhóm':'Ungrouped'),String(i))));
      audio.value=enabled.length>1?'mixed':enabled.length?String(sources.indexOf(enabled[0])):'off';
      audio.onchange=()=>{
        if(editor.getGroupsMap()!==states){check();return;}
        const chosen=audio.value==='off'?null:sources[Number(audio.value)];
        for(const key of sources)if(key!==chosen)editor.setGroupAudio(key,false);
        if(chosen!=null)editor.setGroupAudio(chosen,true);
        check();
      };
      let ready=0;
      for(const key of groups){
        const image=states.get(key)?.image;
        const state=mediaStatus(image);
        const row=document.createElement('li');
        const name=key||(vi()?'Chưa nhóm':'Ungrouped');
        row.textContent=name+' — '+labels[state];
        if(state==='ready'){
          ready++;
          row.textContent+=' · '+(image.videoWidth||image.naturalWidth||image.width)+' × '+(image.videoHeight||image.naturalHeight||image.height);
          if(image instanceof HTMLVideoElement && Number.isFinite(image.duration)){
            row.textContent+=' · '+image.currentTime.toFixed(2)+' / '+image.duration.toFixed(2)+' s';
            if(image.paused && image.currentTime>=image.duration-.05) row.textContent+=vi()?' · Giữ hình':' · Hold';
            if(states.get(key).audioOn)row.textContent+=' · Audio';
          }
        }else row.className='attention';
        list.append(row);
      }
      dialog.querySelector('p').textContent=groups.length?ready+' / '+groups.length+' '+labels.ready:
        (vi()?'Chưa có nhóm LED. Thêm LED và tạo nhóm trước.':'No LED groups. Add LEDs and create a group first.');
    }
    const [again,close]=dialog.querySelectorAll('button');
    again.textContent=vi()?'Kiểm tra lại':'Recheck';again.onclick=check;
    close.textContent=vi()?'Đóng':'Close';close.onclick=()=>dialog.close();
    dialog.onclose=()=>dialog.remove();
    document.body.append(dialog);check();dialog.showModal();
  });
}
