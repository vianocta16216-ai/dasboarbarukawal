// Shared SVG sprite in index.html. Labels may contain server responses or filenames.
// Append them as text nodes only. SVG clicks fall through to the original control.
function setUiLabel(element, icon, text) {
  if (!element) return;
  const ns='http://www.w3.org/2000/svg';
  const graphic=document.createElementNS(ns,'svg');
  graphic.setAttribute('viewBox','0 0 24 24');
  graphic.setAttribute('aria-hidden','true');
  graphic.setAttribute('focusable','false');
  graphic.classList.add('ui-icon');
  const use=document.createElementNS(ns,'use');
  use.setAttribute('href','#ki-'+icon);
  graphic.append(use);
  if (text) graphic.style.marginInlineEnd='.32em';
  element.replaceChildren(graphic,document.createTextNode(String(text??'').trim()));
}

function selectAppView(active) {
  for (const name of ['btnDashboardNav','btnOpdListNav']) {
    const button=document.getElementById(name);
    if (name===active) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
}

function filterOpdList() {
  // The filter changes only the visual list. KPIs, exports and saveData keep all rows.
  const query=document.getElementById('opdSearch').value.toLocaleLowerCase('id').trim();
  const records=document.getElementById('tableBody').rows;
  let count=0;
  for (const record of records) {
    const match=!query || record.cells[1].textContent.toLocaleLowerCase('id').includes(query);
    if (record.hidden===match) record.hidden=!match;
    if (match) count++;
  }
  document.getElementById('opdNoResults').hidden=!records.length || count>0;
  document.getElementById('opdCount').textContent=query ? count+' dari '+records.length+' OPD' : count+' OPD';
}

(() => {
  const search=document.getElementById('opdSearch');
  const scroll=document.getElementById('opdScroll');
  const table=document.getElementById('opdTable');
  const buttons=Array.from(document.querySelectorAll('.column-jumps [data-start]'));
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  let positions=[], frame=0, active=-1;
  const displayGroup=index=>{
    if (index===active) return;
    active=index;
    buttons.forEach((el,i)=>el.setAttribute('aria-pressed',String(i===index)));
  };
  const measure=()=>{
    if (!scroll.clientWidth) return;
    const cols=table.tHead.rows[0].cells;
    const frozen=cols[0].offsetWidth+cols[1].offsetWidth;
    // offsetLeft of the sticky columns changes on scroll. Use only normal headers.
    const limit=scroll.scrollWidth-scroll.clientWidth;
    positions=buttons.map(b=>Math.min(limit,Math.max(0,cols[Number(b.dataset.start)-1].offsetLeft-frozen)));
    scroll.style.scrollPaddingInlineStart=frozen+'px';
    syncGroup();
  };
  function syncGroup() {
    frame=0;
    if (!positions.length) return;
    const left=scroll.scrollLeft+2;
    const index=positions.reduce((best,start,i)=>start<=left ? i : best,0);
    displayGroup(index);
  }
  if (typeof ResizeObserver==='function') {
    const observer=new ResizeObserver(measure);
    observer.observe(scroll);
    observer.observe(table);
  } else {
    window.addEventListener('resize',measure,{passive:true});
  }
  scroll.addEventListener('scroll',()=>{
    if (!frame) frame=requestAnimationFrame(syncGroup);
  },{passive:true});
  buttons.forEach((el,i)=>el.addEventListener('click',()=>{
    measure();
    scroll.scrollTo({left:positions[i]||0,behavior:reduced.matches?'instant':'smooth'});
  }));
  search.addEventListener('input',()=>{filterOpdList();scroll.scrollTop=0;});
  for (const card of document.querySelectorAll('.kpi-grid .kpi')) {
    card.addEventListener('keydown',event=>{
      if ((event.key==='Enter'||event.key===' ') && !event.repeat) {
        event.preventDefault();
        card.click();
      }
    });
  }
})();
