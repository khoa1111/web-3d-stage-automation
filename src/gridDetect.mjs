export function gridCell(name) {
  if (typeof name !== 'string') return null;
  const m = name.match(/^LED_C(\d{1,4})_R(\d{1,4})(?:_\d+)?$/i);
  if (!m) return null;
  const col = parseInt(m[1], 10);
  const row = parseInt(m[2], 10);
  if (col < 1 || row < 1) return null;
  return { col, row };
}

export function gridStats(names) {
  const seen = new Set();
  let duplicates = 0;
  let maxCol = 0;
  let maxRow = 0;

  for (const name of names) {
    const cell = gridCell(name);
    if (!cell) continue;
    const key = `${cell.col},${cell.row}`;
    if (seen.has(key)) {
      duplicates++;
    } else {
      seen.add(key);
      if (cell.col > maxCol) maxCol = cell.col;
      if (cell.row > maxRow) maxRow = cell.row;
    }
  }

  const count = seen.size;
  const missing = maxCol > 0 && maxRow > 0 ? maxCol * maxRow - count : 0;

  return { count, cols: maxCol, rows: maxRow, duplicates, missing };
}

export function findGrids(root,manager){
  const buckets=new Map();
  root.traverse(node=>{
    const cell=gridCell(node.name);
    if(!cell||!node.parent)return;
    const meshes=[];
    node.traverse(o=>{if(o.isMesh)meshes.push(o)});
    if(!buckets.has(node.parent))buckets.set(node.parent,[]);
    buckets.get(node.parent).push({...cell,name:node.name,meshes});
  });
  const used=new Set(manager.listGroups());
  return [...buckets].map(([parent,cells],i)=>{
    const stats=gridStats(cells.map(c=>c.name));
    const layers=cells[0].meshes.length;
    const flat=cells.flatMap(c=>c.meshes);
    const valid=!stats.duplicates && layers>0 && layers<=2 &&
      cells.every(c=>c.meshes.length===layers) &&
      new Set(flat).size===flat.length && !flat.some(m=>manager.has(m.uuid));
    const base='Grid '+String(i+1).padStart(2,'0');
    let group=base,n=1;
    while(used.has(group))group=base+' ('+(++n)+')';
    used.add(group);
    return {group,parent:parent.name,cells,stats,valid,layers};
  });
}

export function addGrids(grids,layer,size,manager,undo,bottomUp=false){
  if(![0,1].includes(layer)||!Number.isInteger(size)||size<1||size>8192)return 0;
  const chosen=grids.filter(g=>g.valid);
  if(!chosen.length)return 0;
  const items=chosen.flatMap(g=>g.cells.map(c=>c.meshes[Math.min(layer,g.layers-1)]));
  if(new Set(items).size!==items.length || items.some(m=>!m||manager.has(m.uuid)))return 0;
  let top=manager.list().reduce((max,l)=>Math.max(max,l.map2d.y+l.map2d.h+32),0);
  undo.pushSnapshot('grid-detect');
  const prior=manager._inBatchAdd;
  manager._inBatchAdd=true;
  try{
    manager.batch(()=>{
      for(const grid of chosen){
        for(const cell of grid.cells){
          const led=manager.add(cell.meshes[Math.min(layer,grid.layers-1)]);
          led.group=grid.group;
          led.name=cell.name;
          Object.assign(led.map2d,{x:(cell.col-1)*size,y:top+(bottomUp?grid.stats.rows-cell.row:cell.row-1)*size,w:size,h:size});
        }
        top+=grid.stats.rows*size+32;
      }
    });
  }finally{manager._inBatchAdd=prior}
  return items.length;
}

export function chooseGrids(root,manager,undo,legacy,applied){
  const grids=findGrids(root,manager);
  if(!grids.length)return legacy();
  const vi=document.documentElement.lang!=='en',t=(v,e)=>vi?v:e;
  const d=document.createElement('dialog');
  d.className='map-batch';
  d.style.maxHeight='85vh';d.style.overflow='auto';
  d.setAttribute('aria-labelledby','grid-title');
  d.innerHTML='<h2 id="grid-title"></h2><p></p><details><summary></summary><ol></ol></details><label><span></span><input type="number" min="1" max="8192" value="128" style="width:80px"></label><label><span></span><select></select></label><p role="status"></p><footer style="flex-wrap:wrap"><button></button><button></button><button class="btn-primary"></button></footer>';
  const el=q=>d.querySelector(q);
  const valid=grids.filter(g=>g.valid),count=valid.reduce((n,g)=>n+g.cells.length,0);
  const paired=valid.some(g=>g.layers===2);
  el('h2').textContent=t('Nhận diện lưới LED','Detect LED grids');
  el('p').textContent=t('Chỉ lấy ô LED_C…_R… theo hàng và cột. Kiểm tra mặt hiển thị sau khi thêm. Các LED khác cần gán riêng.',
    'Only numbered LED_C…_R… cells are included. Check the visible side after adding. Other LEDs need separate assignment.');
  el('summary').textContent=valid.length+' / '+grids.length+t(' lưới · ',' grids · ')+count+t(' ô · Chi tiết',' cells · Details');
  for(const g of grids){
    const li=document.createElement('li');
    li.style.overflowWrap='anywhere';
    li.textContent=g.group+' · '+g.parent+' · '+g.stats.cols+' × '+g.stats.rows+' · '+g.stats.count+
      (g.valid?(g.stats.missing?' · '+g.stats.missing+t(' ô trống',' gaps'):''):g.stats.duplicates?' · '+g.stats.duplicates+t(' tọa độ trùng, bỏ qua',' repeated coordinates, skipped'):t(' · bỏ qua, đã gán hoặc không rõ',' · skipped, assigned or ambiguous'));
    el('ol').append(li);
  }
  const [px,side]=d.querySelectorAll('span');
  px.textContent=t('Cạnh ô vuông 2D (px)','Square layout cell (px)');
  side.textContent=t('Thứ tự mesh trong ô đôi','Mesh order in paired cells');
  const select=el('select'),input=el('input');
  select.add(new Option(t('Chọn mesh','Choose mesh'),''));
  select.add(new Option(t('Thứ nhất','First'),'0'));
  select.add(new Option(t('Thứ hai','Second'),'1'));
  if(!paired){select.value='0';select.parentElement.style.display='none'}
  const label=document.createElement('label'),reverse=document.createElement('input');
  reverse.type='checkbox';
  label.append(reverse,t('Hàng 1 ở dưới cùng','Row 1 at bottom'));
  el('[role=status]').before(label);
  const [cancel,all,apply]=d.querySelectorAll('button');
  cancel.textContent=t('Hủy','Cancel');all.textContent=t('Quét rộng','Broad scan');apply.textContent=t('Thêm lưới','Add grids');
  const status=el('[role=status]');
  const check=()=>{
    apply.disabled=!count||!select.value||!input.value||!input.validity.valid;
    status.textContent=t('Quét rộng có thể chọn cả khung và đèn sân khấu.','Broad scan may include frames and stage lights.');
  };
  input.oninput=select.onchange=check;
  cancel.onclick=()=>d.close();
  all.onclick=()=>{d.close();legacy()};
  apply.onclick=()=>{
    const added=addGrids(grids,Number(select.value),Number(input.value),manager,undo,reverse.checked);
    if(added){d.close();applied(added)}
    else status.textContent=t('Không thể thêm. Kiểm tra lại lựa chọn.','No changes. Review the selection.');
  };
  d.onclose=()=>d.remove();
  check();document.body.append(d);d.showModal();
}
