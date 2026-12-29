// Dev editor only. Keep a single VideoSync transport and the existing FSP group keys.
export function openMapBatch({editor,ledManager,videoSync,urls,rebuild}) {
  const groups = ledManager.listGroups();
  const original = editor.getGroupsMap();
  const vi = document.documentElement.lang !== 'en';
  const t=(a,b)=>vi?a:b;
  const dialog=document.createElement('dialog');
  dialog.className='map-batch';
  dialog.innerHTML='<h2>Multi-MapLED</h2><p></p><input type="file" multiple accept="image/png,image/jpeg,image/webp,image/svg+xml,video/mp4,video/webm"><div class="map-rows"></div><label></label><select class="master"></select><p role="status"></p><footer><button type="button"></button><button class="btn-primary" disabled></button></footer>';
  const get=s=>dialog.querySelector(s), input=get('input'), rows=get('.map-rows'), sound=get('.master'), status=get('[role=status]');
  const [cancel,apply]=dialog.querySelectorAll('button');
  get('p').textContent=t('Mỗi tệp dùng một nhóm LED. Tệp mới thay thế nội dung của nhóm đã chọn. Xuất AI thành PNG hoặc SVG trước khi nhập.','Assign each file to one LED group. Selected groups will have their media replaced. Export AI as PNG or SVG first.');
  cancel.textContent=t('Hủy','Cancel');apply.textContent=t('Áp dụng','Apply');
  get('label').textContent=t('Nguồn âm thanh','Audio source');sound.setAttribute('aria-label',get('label').textContent);
  let busy=false,files=[],picks=[];
  cancel.onclick=()=>dialog.close();
  dialog.oncancel=e=>{if(busy)e.preventDefault()};
  dialog.onclose=()=>dialog.remove();
  function check() {
    const ids=picks.map(p=>p.value);
    const problem=!groups.length?t('Tạo nhóm LED trước.','Create LED groups first.'):
      files.length>groups.length?t('Thiếu nhóm LED.','Not enough groups.'):
      ids.includes('-1')?t('Chọn nhóm cho từng tệp.','Select a group for each file.'):
      new Set(ids).size!==ids.length?t('Một nhóm chỉ nhận một tệp.','Each group accepts one file.'):'';
    status.textContent=problem;apply.disabled=!!problem||!files.length||busy;
  }
  input.onchange=()=>{
    rows.replaceChildren();files=Array.from(input.files);picks=[];
    sound.replaceChildren(new Option(t('Giữ nguồn hiện tại','Keep current source'),'keep'),new Option(t('Không âm thanh','Silent'),'none'));
    files.forEach((file,i)=>{
      const row=document.createElement('label'), name=document.createElement('span'), sel=document.createElement('select');
      name.textContent=file.name;name.title=file.name;
      sel.add(new Option(t('Chọn nhóm','Select group'),'-1'));
      groups.forEach((group,j)=>sel.add(new Option(group||t('Chưa nhóm','Ungrouped'),String(j))));
      const match=groups.findIndex(g=>g&&g.toLowerCase()===file.name.replace(/\.[^.]+$/,'').toLowerCase());
      sel.value=String(match);sel.onchange=check;
      row.append(name,sel);rows.append(row);picks.push(sel);
      if(file.type.startsWith('video/'))sound.add(new Option(file.name,String(i)));
    });
    check();
  };
  apply.onclick=async()=>{
    check();if(apply.disabled)return;
    const targets=picks.map(s=>groups[+s.value]);
    const master=sound.value;
    busy=true;[input,apply,cancel,sound,...picks].forEach(e=>e.disabled=true);
    const pending=[];
    try {
      for(const f of files){
        status.textContent=t('Đang kiểm tra ','Checking ')+f.name;
        const video=f.type.startsWith('video/');
        if(!video&&!f.type.startsWith('image/'))throw Error(f.name);
        const el=video?document.createElement('video'):new Image(),url=URL.createObjectURL(f);
        pending.push({el,url,f,video});
        if(video){el.muted=true;el.playsInline=true;el.preload='auto'}
        await new Promise((resolve,reject)=>{
          const done=ok=>{clearTimeout(timer);el.onload=el.onerror=el.onloadeddata=null;ok?resolve():reject(Error(f.name))};
          const timer=setTimeout(()=>done(false),30000);
          if(video)el.onloadeddata=()=>done(true);else el.onload=()=>done(true);
          el.onerror=()=>done(false);el.src=url;
        });
      }
      if(editor.getGroupsMap()!==original||targets.some(g=>!ledManager.listGroups().includes(g)))throw Error(t('Nhóm đã thay đổi','Group list changed'));
      videoSync.pause();
      if(master!=='keep')for(const [name] of editor.groupsWithState())editor.setGroupAudio(name,false);
      pending.forEach((item,i)=>{
        const {el,url,f,video}=item;
        editor.setActiveGroup(targets[i]);
        editor.setMapledImage(el,f);
        item.applied=true;
        if(video)urls.push(url);
        editor.autoFitMapled();
      });
      if(master!=='keep'&&master!=='none')editor.setGroupAudio(targets[+master],true);
      editor.setActiveGroup(targets[0]);rebuild(targets[0]);
      videoSync.refresh();videoSync.seek(0);dialog.close();
    }catch(err){status.textContent=t('Không thể nạp ','Cannot load ')+err.message}
    finally{
      for(const item of pending)if(!item.applied||!item.video)URL.revokeObjectURL(item.url);
      busy=false;[input,apply,cancel,sound,...picks].forEach(e=>e.disabled=false);
    }
  };
  document.body.append(dialog);check();dialog.showModal();
}
