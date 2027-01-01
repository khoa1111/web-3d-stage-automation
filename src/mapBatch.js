// Dev editor only. Keep a single VideoSync transport and the existing FSP group keys.
import { isMapledVideo, mapledImageSource } from './mapledImport.mjs';
import { disposeMapledVideo } from './editor2d.js';

function waitForDecode(el, url, video, fileName, signal) {
  return new Promise((resolve, reject) => {
    let tid;
    const cleanup = () => {
      clearTimeout(tid);
      signal.removeEventListener('abort', onAbort);
      el.onload = el.onloadeddata = el.onerror = null;
    };
    const onAbort = () => { cleanup(); reject(signal.reason); };
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error(fileName)); };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort);
    tid = setTimeout(fail, 30000);
    if (video) el.onloadeddata = done; else el.onload = done;
    el.onerror = fail;
    try { el.src = url; } catch { fail(); }
  });
}

function applyBatch({editor, videoSync, urls, rebuild}, pending, targets, master) {
  videoSync.pause();
  if (master !== 'keep')
    for (const [name] of editor.groupsWithState()) editor.setGroupAudio(name, false);
  pending.forEach((item, i) => {
    const {el, url, f, video} = item;
    const key = targets[i];
    editor.setMapledImage(el, f, null, false, key);
    item.applied = true;
    if (video) urls.push(url);
    editor.autoFitMapled(key);
  });
  if (master !== 'keep' && master !== 'none') editor.setGroupAudio(targets[+master], true);
  editor.setActiveGroup(targets[0]);
  rebuild(targets[0]);
  videoSync.refresh();
  videoSync.seek(0);
}

export function openMapBatch({editor,ledManager,videoSync,urls,rebuild}) {
  const groups = ledManager.listGroups();
  const sameContext = editor.captureMapledContext();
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
  let active;
  const cancelBatch = () => active?.abort();
  cancel.onclick=()=>{ cancelBatch(); dialog.close(); };
  dialog.oncancel=cancelBatch;
  dialog.onclose=()=>{ cancelBatch(); dialog.remove(); };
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
      if(isMapledVideo(file))sound.add(new Option(file.name,String(i)));
    });
    check();
  };
  apply.onclick=async()=>{
    check();if(apply.disabled)return;
    const targets=picks.map(s=>groups[+s.value]);
    const master=sound.value;
    const controller = new AbortController();
    active = controller;
    const {signal} = controller;
    busy=true;[input,apply,sound,...picks].forEach(e=>e.disabled=true);
    const pending=[], reservations=[];
    const stale = () => Error(t('Nhóm hoặc nguồn đã thay đổi. Mở lại Multi-MapLED.',
      'Group or source changed. Reopen Multi-MapLED.'));
    const invalidate = () => controller.abort(stale());
    const ensureCurrent = () => {
      // close() clears open synchronously, before the queued close event.
      if (!dialog.open) controller.abort();
      if (signal.aborted) throw signal.reason;
      const available = ledManager.listGroups();
      if (!sameContext() || targets.some(key => !available.includes(key)) ||
          reservations.some(request => !request.current())) {
        throw stale();
      }
    };
    try {
      ensureCurrent();
      for (const key of targets) reservations.push(editor.beginMapledImport(key, invalidate));
      for(const f of files){
        status.textContent=t('Đang kiểm tra ','Checking ')+f.name;
        const video=isMapledVideo(f);
        const source = video ? f : mapledImageSource(f);
        if (!source) throw Error(f.name);
        const el=video?document.createElement('video'):new Image(),url=URL.createObjectURL(source);
        pending.push({el,url,f,video});
        if(video){el.muted=true;el.playsInline=true;el.preload='auto'}
        await waitForDecode(el,url,video,f.name,signal);
        ensureCurrent();
      }
      // setMapledImage cancels pending imports for its target.
      for (const request of reservations) request.finish();
      active = null;
      applyBatch({editor, videoSync, urls, rebuild}, pending, targets, master);
      dialog.close();
    } catch(err) {
      if (dialog.open && err.name !== 'AbortError')
        status.textContent=t('Không thể nạp ','Cannot load ')+err.message;
    } finally {
      active = null;
      for (const request of reservations) request.finish();
      for (const {el,url,video,applied} of pending) {
        if (video && !applied) disposeMapledVideo(el);
        if (!video && !applied) el.removeAttribute?.('src');
        if (!video || !applied) URL.revokeObjectURL(url);
      }
      busy=false;[input,apply,sound,...picks].forEach(e=>e.disabled=false);
    }
  };
  document.body.append(dialog);check();dialog.showModal();
}
