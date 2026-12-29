export function readLayout(fields) {
  if (!fields) return null;

  // Accepts optional sign, integer digits, optional decimal fraction.
  // Rejects exponent (e/E), hex (0x), blanks, and anything else.
  const FORMAT = /^[+-]?\d+(\.\d+)?$/;

  function parse(str, positiveOnly) {
    if (typeof str !== 'string') return null;
    const s = str.trim();
    if (!FORMAT.test(s)) return null;
    const n = Number(s);
    if (!isFinite(n)) return null;
    if (Math.abs(n) > 1e7) return null;
    if (positiveOnly && n <= 0) return null;
    return n;
  }

  const x = parse(fields.x, false);
  const y = parse(fields.y, false);
  const w = parse(fields.w, true);
  const h = parse(fields.h, true);

  if (x === null || y === null || w === null || h === null) return null;

  return { x, y, w, h };
}

export function openLayout(manager,undo) {
  const vi=document.documentElement.lang!=='en';
  const t=(v,e)=>vi?v:e;
  const panel=document.createElement('dialog');
  panel.className='map-batch pixel-editor';
  panel.setAttribute('aria-labelledby','pixel-title');
  panel.innerHTML='<form><h2 id="pixel-title">Mapping · px</h2><p></p><select aria-label="LED"></select><div class="pixel-grid"></div><p role="status"></p><footer><button type="button"></button><button class="btn-primary" type="submit"></button></footer></form>';
  const form=panel.querySelector('form');
  const [cancel,apply]=form.querySelectorAll('button');
  const [hint,status]=form.querySelectorAll('p');
  const pick=form.querySelector('select');
  const grid=form.querySelector('.pixel-grid');
  const inputs={};
  for(const k of ['x','y','w','h']){
    const label=document.createElement('label');
    label.textContent=k.toUpperCase();
    const input=document.createElement('input');
    input.inputMode='decimal';input.autocomplete='off';
    label.append(input);grid.append(label);inputs[k]=input;
  }
  hint.textContent=t('Tọa độ trên mặt phẳng 2D. W và H điều chỉnh vùng ánh xạ, giữ nguyên kích thước LED thực.',
    '2D layout coordinates. W and H resize the mapping area and preserve physical LED dimensions.');
  for(const led of manager.list()){
    const name=(led.group||'—')+' / '+(led.name||led.id);
    pick.add(new Option(name,led.id));
  }
  const current=[...manager.selection][0];
  if(current&&manager.get(current))pick.value=current;
  let led;
  function refresh(){
    led=manager.get(pick.value);
    for(const [k,input] of Object.entries(inputs)){
      input.value=led?String(led.map2d[k]):'';
      input.disabled=!led||led.locked;
    }
    apply.disabled=!led||led.locked;
    status.textContent=!led?t('Chưa có LED.','No LEDs yet.'):led.locked?t('LED đang khóa.','This LED is locked.'):'';
  }
  pick.onchange=refresh;
  cancel.textContent=t('Đóng','Close');cancel.onclick=()=>panel.close();
  apply.textContent=t('Áp dụng','Apply');
  panel.addEventListener('keydown',e=>e.stopPropagation());
  form.onsubmit=e=>{
    e.preventDefault();
    if(!led||manager.get(pick.value)!==led||led.locked){refresh();return;}
    const patch=readLayout(Object.fromEntries(Object.entries(inputs).map(([k,i])=>[k,i.value])));
    if(!patch){status.textContent=t('Nhập số hợp lệ. W và H phải lớn hơn 0.','Enter valid numbers. W and H must be positive.');return;}
    if(Object.keys(patch).some(k=>patch[k]!==led.map2d[k])){
      undo.pushSnapshot('pixel-layout');
      manager.updateMap2d(led.id,patch);
    }
    manager.select(led.id);
    panel.close();
  };
  panel.onclose=()=>panel.remove();
  refresh();document.body.append(panel);panel.showModal();
}
