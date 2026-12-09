import {$,el} from './ui.js';

const groups=[
  {name:'Bid–ask spread',unit:'USD',keys:['min','max'],scale:10},
  {name:'Trading volume',unit:'shares',keys:['volumeMin','volumeMax'],scale:3000000,whole:true},
  {name:'Last price',unit:'USD',keys:['priceMin','priceMax'],scale:1000},
  {name:'Average daily volume',unit:'20 prior sessions',keys:['avgVolumeMin','avgVolumeMax'],scale:3000000,whole:true,optional:true}
];
const fields=groups.flatMap(group=>group.keys);
export const rangeValues=()=>({...Object.fromEntries(fields.map(id=>[id,$(id).valueAsNumber])),
  avgVolumeEnabled:$('avgVolumeEnabled').checked,universe:$('universe').value,riskLimit:$('riskLimit').valueAsNumber});
function showLimit(){
  const enabled=$('universe').value==='risk';
  if(!enabled && !$('riskLimit').validity.valid)$('riskLimit').value=0;
  $('riskLabel').hidden=!enabled;$('riskLimit').disabled=!enabled;
}

function paint(group){
  const [low,high]=group.keys.map(id=>$(id));
  low.setCustomValidity('');
  if(low.valueAsNumber>high.valueAsNumber)low.setCustomValidity('Minimum exceeds maximum.');
  const rail=$(low.id+'Rail');
  const ceiling=Math.min(Number(high.max),Math.max(Number(rail.dataset.ceiling) || group.scale,low.valueAsNumber || 0,high.valueAsNumber || 0));
  rail.dataset.ceiling=ceiling;
  for(const [index,field] of [low,high].entries()){
    const slider=$(field.id+'Slider');
    if(group.optional)field.disabled=slider.disabled=!$('avgVolumeEnabled').checked;
    slider.max=ceiling;
    slider.value=field.value || (index?ceiling:0);
    rail.style.setProperty(index?'--high':'--low',100*slider.valueAsNumber/ceiling+'%');
  }
  rail.classList.toggle('at-ceiling',low.valueAsNumber===ceiling);
}
export function showRanges(filters){
  $('universe').value=filters.universe??'new';
  $('riskLimit').value=filters.riskLimit??0;
  showLimit();
  $('avgVolumeEnabled').checked=filters.avgVolumeEnabled===true;
  $('avgVolumeEnabled').disabled=filters.avgVolumeEnabled===undefined;
  for(const id of fields)$(id).value=filters[id]??(id==='avgVolumeMax'?3000000:0);
  for(const group of groups){delete $(group.keys[0]+'Rail').dataset.ceiling;paint(group);}
}
export function initRanges(onEdit){
  $('universe').onchange=()=>{showLimit();onEdit();};
  $('riskLimit').oninput=onEdit;
  for(const group of groups){
    const box=el('fieldset'),legend=el('legend',group.name);
    if(group.optional){
      const toggle=el('input'),label=el('label');
      toggle.type='checkbox';toggle.id='avgVolumeEnabled';
      label.append(toggle,document.createTextNode(group.name));legend.replaceChildren(label);
      toggle.onchange=()=>{
        if(!toggle.checked && group.keys.some(id=>!$(id).validity.valid)){
          $(group.keys[0]).value=0;$(group.keys[1]).value=group.scale;
        }
        paint(group);onEdit();
      };
    }
    legend.append(el('small',group.unit));
    const pair=el('div',null,'range-pair'),rail=el('div',null,'range-rail');
    rail.id=group.keys[0]+'Rail';
    for(const [index,key] of group.keys.entries()){
      const labelText=index?'Maximum':'Minimum';
      const label=el('label',index?'Max':'Min'),field=el('input'),slider=el('input');
      field.type='number';field.id=key;field.required=true;field.min=0;
      field.max=group.whole && !group.optional?group.scale:1e9;field.step=group.whole?'1':'any';
      field.setAttribute('aria-label',labelText+' '+group.name.toLowerCase());
      slider.type='range';slider.id=key+'Slider';slider.min=0;slider.max=group.scale;slider.step=group.whole?'1':'0.01';
      slider.setAttribute('aria-label',labelText+' '+group.name.toLowerCase()+' slider');
      field.oninput=()=>{paint(group);onEdit();};
      slider.oninput=()=>{
        const other=$(group.keys[1-index]).valueAsNumber;
        const v=slider.valueAsNumber;
        field.value=Number.isFinite(other)?(index?Math.max(other,v):Math.min(other,v)):v;
        paint(group);onEdit();
      };
      label.append(field);pair.append(label);rail.append(slider);
    }
    box.append(legend,pair,rail);$('scanRanges').append(box);
  }
}
