import { matchesQuestionOptions } from './score-filter.js';
const token=location.hash.slice(1) || sessionStorage.getItem('gui-token') || ''; if(token) sessionStorage.setItem('gui-token',token); history.replaceState(null,'',location.pathname);
const $=id=>document.getElementById(id);
let current=null, selection=new Set(), filter='', itemAnchor=null, savedAnchor=null, refreshSequence=0, quickSubmitting=false;
const scoredModes=['daimon','required-items','category-questions'];
const groupValue=name=>document.querySelector(`input[name="${name}"]:checked`)?.value ?? '';
function chosenColors(prefix){
  return $(prefix+'mode').value==='color'
    ? [...$(prefix+'colors').querySelectorAll('input:checked')].map(box=>box.value) : null;
}
function showMode(prefix){
  const color=$(prefix+'mode').value==='color';
  $(prefix+'colors').hidden=!color;
  $(prefix+'max-score').closest('label').hidden=color;
}
function restoreCriteria(prefix,d){
  $(prefix+'mode').value=d.colors?'color':'percent';
  for(const box of $(prefix+'colors').querySelectorAll('input'))box.checked=(d.colors??['red','yellow']).includes(box.value);
  $(prefix+'max-score').value=d.maxScore??'';
  showMode(prefix);
}
function restoreNormal(d){
  restoreCriteria('',d.practiceMode==='unpracticed'?{colors:[],maxScore:null}:d);
  $('include-unpracticed').checked=d.practiceMode!=='practiced';
  $('review-only').checked=false;
}
$('criteria').addEventListener('change',()=>{showMode('');applyScoreConditions({select:true,clearReview:true});});
$('quick-criteria').addEventListener('change',()=>{showMode('quick-');updateQuickState();});
$('save-defaults').addEventListener('click',async()=>{
  const field=$('quick-max-score');
  if(!field.reportValidity())return;
  const d={colors:chosenColors('quick-'),practiceMode:getQuickPractice(),maxScore:field.value===''?null:field.valueAsNumber};
  try{
    await api('/api/score-defaults',d);
    restoreNormal(d);
    applyScoreConditions({select:true});
    $('quick-status').textContent='既定の取得条件を保存しました。';
  }catch(e){$('quick-status').textContent=e.message;}
});
function scoreOptions(){
  const field=$('max-score');
  const applies=current && !$('question-options').hidden;
  const colors=applies?chosenColors(""):null;
  const invalid=applies && !colors && !field.validity.valid;
  return {invalid, colors, maxScore:applies && !colors && field.value!=='' && !invalid?field.valueAsNumber:null,
    includeUnpracticed:!applies || $('include-unpracticed').checked,
    reviewOnly:!!current && !$('review-options').hidden && $('review-only').checked};
}
function scoreMatches(item,options=scoreOptions()){
  return !options.invalid && (!scoredModes.includes(current?.mode) || matchesQuestionOptions(item,options));
}
function populateSubjects(subjects){
  $('subject-filter').replaceChildren(...['',...subjects].map(value=>{
    const label=document.createElement('label'), radio=document.createElement('input');
    radio.type='radio';radio.name='subject-filter';radio.value=value;radio.checked=value==='';
    label.append(radio,document.createTextNode(value || 'すべての科目'));return label;
  }));
}
function selectRange(visible,selected,start,end,checked=true){
  const a=visible.findIndex(x=>x.index===start),b=visible.findIndex(x=>x.index===end);
  if(a<0||b<0)return false;
  for(const item of visible.slice(Math.min(a,b),Math.max(a,b)+1))checked?selected.add(item.index):selected.delete(item.index);
  return true;
}
function setupRange(prefix,visible,selected,render){
  $(prefix+'-select').addEventListener('click',()=>{
    const list=visible(),a=Number($(prefix+'-start').value),b=Number($(prefix+'-end').value);
    if(!Number.isInteger(a)||!Number.isInteger(b)||a<1||b<1||a>list.length||b>list.length){$(prefix+'-error').textContent='表示中の番号を入力してください';return;}
    $(prefix+'-error').textContent='';selectRange(list,selected(),list[a-1].index,list[b-1].index);render();
  });
}
function visibleItems(){
  const subject=groupValue('subject-filter'), options=scoreOptions();
  return current ? current.items.filter(x=>`${x.title} ${x.category||''}`.toLocaleLowerCase().includes(filter) &&
    (!subject || x.subject===subject) && scoreMatches(x,options)) : [];
}
async function api(path,body) {
  const result=await fetch(path,{method:body?'POST':'GET',headers:{'x-app-token':token,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const data=await result.json(); if(!result.ok)throw Error(data.error||'操作できません'); return data;
}
function render(s) {
  if(!current && s.defaults){
    restoreCriteria('quick-',s.defaults);
    document.querySelector('input[name="quick-practice"][value="'+s.defaults.practiceMode+'"]').checked=true;
    restoreNormal(s.defaults);
  }
  if(!current || current.dataDir!==s.dataDir) $('data-dir').value=s.dataDir;
  const busyChanged=!current || current.busy!==s.busy;
  const preserveLegacyReview=current?.mode==='categories' && s.mode==='category-questions' && $('review-only').checked;
  const changed=!current || current.revision!==s.revision || JSON.stringify(current.resumeIndices)!==JSON.stringify(s.resumeIndices) || current.mode!==s.mode || JSON.stringify(current.items)!==JSON.stringify(s.items);
  if(changed){selection=new Set(s.resumeIndices || []);itemAnchor=null;filter='';$('filter').value='';$('review-only').checked=!!s.reviewOnly;$('force-download').checked=false;
    const subjects=[...new Set(s.items.map(x=>x.subject).filter(Boolean))];
    populateSubjects(subjects);
    if(preserveLegacyReview){
      restoreCriteria('',{maxScore:80});$('include-unpracticed').checked=false;
    } else if(s.resumeOptions){
      restoreCriteria('',s.resumeOptions);
      $('include-unpracticed').checked=s.resumeOptions.includeUnpracticed!==false;
      $('force-download').checked=s.resumeOptions.force===true;
    }
  }
  current=s;$('status').textContent=s.status;
  if(s.quick)$('quick-status').textContent=s.quick.message;
  updateQuickState();
  for(const id of ['exercise-type','scope-row','discover','resume'])$(id).disabled=s.busy;$('cancel').hidden=!s.busy||!s.counts;
  $('open-output').disabled=s.busy;$('load-recent').disabled=s.busy;$('set-data-dir').disabled=s.busy;$('choose-data-dir').disabled=s.busy;$('load-folder').disabled=s.busy;$('choose-files-dir').disabled=s.busy;$('load-files').disabled=s.busy;
  $('data-dir-status').textContent=`PDFの保存先: ${s.outputDir}`;
  $('selection').hidden=!s.mode;$('results').hidden=!s.counts;
  $('category').textContent=s.mode==='daimon' ? `${s.category}（科目: ${s.subject||'要入力'}）` : ['categories','required'].includes(s.mode) ? '科目や分野を選ぶと、含まれる全問題を1問ずつ取得します。' : s.mode==='required-items' ? `${s.category}（科目: ${s.subject}）` : s.mode==='category-questions' ? '分野を横断して、取得する問題を選択できます。'  : '年度・科目を選択してください。';
  $('subject-filter-row').hidden=!['year','categories','required','category-questions'].includes(s.mode);
  $('review-options').hidden=!['daimon','categories'].includes(s.mode);
  $('question-options').hidden=!['daimon','required-items','categories','required','category-questions'].includes(s.mode);
  const bulk=['categories','required'].includes(s.mode);
  $('select-unpracticed').hidden=$('select-score').hidden=bulk;
  $('score-help').textContent=bulk?'取得時に分野内の問題を条件で絞ります。チェックで選ぶのは分野です。':'色や得点率を変更すると、条件に合う表示中の問題を自動選択します。得点率の上限を空欄にすると、色や得点率に関係なく選べます。';
  $('load-questions').hidden=!['categories','required'].includes(s.mode);$('load-questions').disabled=s.busy||!selection.size;
  $('criteria').disabled=s.busy;$('max-score').disabled=s.busy;$('include-unpracticed').disabled=s.busy;$('select-unpracticed').disabled=s.busy;
  $('review-only').disabled=s.busy;$('force-download').disabled=s.busy;
  $('subject-row').hidden=s.mode!=='daimon'||!!s.subject;
  $('count').textContent=`${s.items.length}件`;$('path').textContent=s.outputDir;
  $('finish-recent').hidden=s.busy || !(s.counts?.saved>0);
  $('counts').textContent=s.counts ? `保存 ${s.counts.saved}件　スキップ ${s.counts.skipped}件　失敗 ${s.counts.failed}件　未処理 ${s.counts.remaining}${['categories','required'].includes(s.mode)?'分野':'件'}` : '';
  $('progress').replaceChildren(...s.progress.map(text=>{const li=document.createElement('li');li.textContent=text;return li;}));
  if(changed && scoredModes.includes(s.mode) && !(s.resumeIndices?.length)){
    const opts=scoreOptions();
    if(!opts.invalid && (opts.colors || opts.maxScore!==null || !opts.includeUnpracticed))
      for(const item of visibleItems())selection.add(item.index);
  }
  if(changed || busyChanged)renderItems();
  updateSavedButtons();
  if(busyChanged && !$('rename-panel').hidden)updateSavedActionState();
}
function renderItems(){
  if(!current)return;
  const visible=visibleItems(), options=scoreOptions();
  $('items').replaceChildren(...visible.map((item,position)=>{const label=document.createElement('label');label.className='item';const box=document.createElement('input');box.type='checkbox';box.checked=selection.has(item.index);box.disabled=current.busy;box.addEventListener('click',e=>{if(!(e.shiftKey && itemAnchor!==null && selectRange(visible,selection,itemAnchor,item.index,box.checked)))box.checked?selection.add(item.index):selection.delete(item.index);itemAnchor=item.index;renderItems();});const title=document.createElement('span');title.textContent=`${position+1}. ${item.category ? item.category+' / ' : ''}${item.title}${['daimon','required-items','category-questions'].includes(current.mode) ? '（'+(item.practiceCount===0?'未演習、':({red:'赤',yellow:'黄',blue:'青'}[item.scoreColor]??'色不明')+'、')+'最高得点率: '+(item.scoreRate===null?'未判定':item.scoreRate+'%')+'）' : ''}`;label.append(box,title);return label;}));
  $('all').checked=visible.length>0&&visible.every(x=>selection.has(x.index));$('all').indeterminate=visible.some(x=>selection.has(x.index))&&!$('all').checked;
  $('all').disabled=current.busy||!visible.length;$('filter').disabled=current.busy;$('subject-filter-row').disabled=current.busy;$('subject').disabled=current.busy;
  $('range-select').disabled=current.busy||!visible.length;
  $('load-questions').disabled=current.busy||!selection.size;
  const selected=current.items.filter(x=>selection.has(x.index) && scoreMatches(x,options)).length;
  $('selected').textContent=`${selected}件を選択中`;
  $('start').disabled=current.busy||options.invalid||!selected;
  $('select-score').disabled=current.busy||options.invalid||!visible.length;
  $('select-unpracticed').disabled=current.busy||!options.includeUnpracticed||options.reviewOnly||!visible.some(x=>x.practiceCount===0);
  const active=options.colors || options.maxScore!==null || !options.includeUnpracticed || options.reviewOnly;
  $('score-status').classList.toggle('invalid',options.invalid);
  $('score-status').textContent=options.invalid?'0〜101の数値で指定してください。':
    (active && scoredModes.includes(current.mode)?`条件に合う表示中の問題: ${visible.length}件`:'');
}
function applyScoreConditions({select=false,clearReview=false}={}){
  if(!current || current.busy)return;
  if(clearReview)$('review-only').checked=false;
  itemAnchor=null;
  const options=scoreOptions();
  if(!options.invalid && scoredModes.includes(current.mode)){
    for(const x of current.items)if(!scoreMatches(x,options))selection.delete(x.index);
    if(select)for(const x of visibleItems())selection.add(x.index);
  }
  renderItems();
}
setupRange('range',visibleItems,()=>selection,renderItems);
$('filter').addEventListener('input',e=>{filter=e.target.value.trim().toLocaleLowerCase();itemAnchor=null;renderItems();});
$('subject-filter').addEventListener('change',()=>{itemAnchor=null;renderItems();});
$('all').addEventListener('change',e=>{for(const x of visibleItems())e.target.checked?selection.add(x.index):selection.delete(x.index);renderItems();});
$('review-only').addEventListener('change',()=>{if($('review-only').checked)restoreCriteria('',{maxScore:null});applyScoreConditions();});
$('max-score').addEventListener('input',()=>applyScoreConditions({select:$('max-score').value!=='',clearReview:true}));
$('include-unpracticed').addEventListener('change',()=>applyScoreConditions({select:true,clearReview:true}));
$('select-score').addEventListener('click',()=>applyScoreConditions({select:true}));
async function action(path,body){try{await api(path,body);await refresh();}catch(e){$('status').textContent=e.message;}}
async function chooseFolder(input,status){try{const data=await api('/api/choose-folder',{});$(input).value=data.path;}catch(e){$(status).textContent=e.message;}}
$('open-output').addEventListener('click',async()=>{try{await api('/api/open-output',{});}catch(e){$('data-dir-status').textContent=e.message;}});
$('choose-data-dir').addEventListener('click',()=>chooseFolder('data-dir','data-dir-status'));
$('choose-files-dir').addEventListener('click',()=>chooseFolder('files-dir','rename-status'));
$('set-data-dir').addEventListener('click',async()=>{try{const data=await api('/api/data-dir',{path:$('data-dir').value.trim()});$('data-dir').value=data.dataDir;$('rename-panel').hidden=true;await refresh();}catch(e){$('data-dir-status').textContent=e.message;}});
function updateLoadControls(){
  const type=groupValue('exercise-type'), scope=groupValue('exercise-scope');
  $('scope-row').hidden=type==='year';
  $('resume-options').hidden=type==='required';
  $('load-help').textContent=type==='year' ? '年度と科目を選べます。' : scope==='current' ? 'POSで対象の分野を開いてから読み込んでください。' : '科目や分野を選んで取得できます。分野内の問題を個別に選ぶこともできます。';
}
$('exercise-type').addEventListener('change',updateLoadControls);
$('exercise-scope').addEventListener('change',updateLoadControls);
$('discover').addEventListener('click',()=>{
  const type=groupValue('exercise-type'), currentScope=groupValue('exercise-scope')==='current';
  const mode=type==='year' ? 'year' : type==='daimon' ? (currentScope?'daimon':'categories') : (currentScope?'required-items':'required');
  return action('/api/discover',{mode});
});
$('resume').addEventListener('click',()=>action('/api/discover',{mode:groupValue('exercise-type')==='year'?'year':'categories',resume:true}));
updateLoadControls();
$('load-questions').addEventListener('click',()=>action('/api/load-questions',{indices:[...selection].sort((a,b)=>a-b)}));
$('select-unpracticed').addEventListener('click',()=>{for(const item of visibleItems())if(item.practiceCount===0)selection.add(item.index);renderItems();});
$('cancel').addEventListener('click',()=>action('/api/cancel',{}));
$('start').addEventListener('click',()=>{
  const {invalid,...options}=scoreOptions();
  if(!current || invalid || current.busy)return;
  const indices=current.items.filter(i=>selection.has(i.index) && scoreMatches(i,options)).map(i=>i.index).sort((a,b)=>a-b);
  return action('/api/start',{indices,subject:$('subject').value,force:$('force-download').checked,...options});
});
async function refresh(){
  const key=++refreshSequence;
  try{const data=await api('/api/status');if(key===refreshSequence)render(data);}
  catch{if(key===refreshSequence)$('status').textContent='GUIとの接続が切れました。ターミナルから再起動してください。';}
}
void refresh();setInterval(refresh,1500);

let savedFiles=[], renamedSelection=new Set();
let savedBusy=false, savedListingRoot='';
const footeredFiles=new Map();
const savedKey=file=>JSON.stringify([savedListingRoot,file.path]);
const footerIndices=()=>[...renamedSelection].filter(i=>savedFiles[i]&&!footeredFiles.has(savedKey(savedFiles[i]))).sort((a,b)=>a-b);
const localToday=new Date();
const today=[localToday.getFullYear(),String(localToday.getMonth()+1).padStart(2,'0'),String(localToday.getDate()).padStart(2,'0')].join('-');
$('rename-date').value=today;
$('quick-date').value=today;
const getQuickPractice=()=>document.querySelector('input[name="quick-practice"]:checked')?.value || 'mixed';
function updateQuickState(){
  const busy=quickSubmitting || savedBusy || !!current?.busy;
  $('quick-practice').disabled=busy;
  for(const id of ['save-defaults','quick-run','quick-limit','quick-date']) $(id).disabled=busy;
  $('quick-criteria').disabled=busy || getQuickPractice()==='unpracticed';
  $('quick-max-score').disabled=!!chosenColors('quick-') || busy || getQuickPractice()==='unpracticed';
}
$('quick-practice').addEventListener('change',updateQuickState);
$('quick-form').addEventListener('submit',async e=>{
  e.preventDefault();
  if(quickSubmitting || savedBusy || current?.busy || !$('quick-form').reportValidity())return;
  const field=$('quick-max-score'),limit=$('quick-limit'),date=$('quick-date').value;
  const practiceMode=getQuickPractice();
  const colors=chosenColors('quick-');
  const body={date,practiceMode,colors,maxScore:colors||practiceMode==='unpracticed'||field.value===''?null:field.valueAsNumber,limit:limit.value===''?null:limit.valueAsNumber};
  quickSubmitting=true;updateQuickState();
  $('quick-status').textContent='POSで開いている大問別の候補を読み込んでいます…';
  try{await api('/api/quick-run',body);await refresh();}
  catch(err){$('quick-status').textContent=err.message;}
  finally{quickSubmitting=false;updateQuickState();}
});
function visibleSaved(){const term=$('rename-filter').value.trim().toLocaleLowerCase();return savedFiles.map((file,index)=>({...file,index})).filter(f=>`${f.name} ${f.folder}`.toLocaleLowerCase().includes(term));}
function renderSaved(){
  const visible=visibleSaved();
  $('saved-files').replaceChildren(...visible.map((file,position)=>{
    const label=document.createElement('label');label.className='item';
    const box=document.createElement('input');box.type='checkbox';box.checked=renamedSelection.has(file.index);box.disabled=savedBusy||!!current?.busy;
    box.addEventListener('click',e=>{if(!(e.shiftKey && savedAnchor!==null && selectRange(visible,renamedSelection,savedAnchor,file.index,box.checked)))box.checked?renamedSelection.add(file.index):renamedSelection.delete(file.index);savedAnchor=file.index;renderSaved();});
    const text=document.createElement('span');text.className='item-text';const name=document.createElement('span');name.textContent=`${position+1}. ${file.name}`;
    const folder=document.createElement('small');folder.textContent=file.folder;text.append(name,folder);label.append(box,text);return label;
  }));
  const all=$('rename-all');all.checked=visible.length>0&&visible.every(x=>renamedSelection.has(x.index));all.indeterminate=visible.some(x=>renamedSelection.has(x.index))&&!all.checked;all.disabled=savedBusy||!!current?.busy||!visible.length;
  $('rename-selected').textContent=`${renamedSelection.size}件を選択中`;
  updateSavedActionState();
  const first=savedFiles[[...renamedSelection][0]], date=$('rename-date').value;
  const copying=document.querySelector('input[name=date-action]:checked').value==='copy';
  $('rename-start').textContent=copying?'日付付きコピーを作成':'日付を付ける';
  $('rename-preview').textContent=first&&date ? `${copying?'コピー':'変更'}例: ${date.replaceAll('-','')}-${first.name.replace(/^\d{8}-/,'')}` : '';
}
function updateSavedActionState(){
  const blocked=savedBusy||!!current?.busy;
  $('rename-start').disabled=blocked||!renamedSelection.size||!$('rename-date').value;
  $('filename-footer').disabled=blocked||!footerIndices().length;
  $('footer-target-count').textContent=renamedSelection.size ? `追加対象 ${footerIndices().length}件（この画面で追加済みのPDFは除外）` : '';
  for(const id of ['rename-filter','rename-date','saved-range-select','saved-range-start','saved-range-end'])$(id).disabled=blocked;
  for(const input of document.querySelectorAll('input[name=date-action]'))input.disabled=blocked;
  $('rename-all').disabled=blocked||!visibleSaved().length;
  for(const input of $('saved-files').querySelectorAll('input'))input.disabled=blocked;
}
setupRange('saved-range',visibleSaved,()=>renamedSelection,renderSaved);
document.querySelectorAll('input[name=date-action]').forEach(r=>r.addEventListener('change',renderSaved));
$('rename-filter').addEventListener('input',()=>{savedAnchor=null;renderSaved();});$('rename-date').addEventListener('input',renderSaved);
$('rename-all').addEventListener('change',e=>{const term=$('rename-filter').value.trim().toLocaleLowerCase();savedFiles.forEach((f,i)=>{if(`${f.name} ${f.folder}`.toLocaleLowerCase().includes(term))e.target.checked?renamedSelection.add(i):renamedSelection.delete(i);});renderSaved();});
function finishSavedOperation(){
  savedBusy=false;updateSavedButtons();renderSaved();
}
function updateSavedButtons(){
  updateQuickState();
  for(const id of ['finish-recent','load-recent','load-files','load-folder','choose-files-dir','set-data-dir','choose-data-dir'])$(id).disabled=savedBusy||!!current?.busy;
}
function beginSavedOperation(){
  if(savedBusy||current?.busy)return false;
  savedBusy=true;updateSavedButtons();renderSaved();return true;
}
function displaySavedResults(items,labels){
  $('rename-results').replaceChildren(...items.map(r=>{
    const li=document.createElement('li');
    li.textContent=`${labels[r.status]||r.status}: ${r.name}${r.error?' — '+r.error:''}`;return li;
  }));
}
async function loadSaved(mode){
  if(!beginSavedOperation())return;
  try {
    const isFolder=mode==='folder', recent=mode==='recent';
    const root=current?.dataDir || '';
    const data=await api(isFolder?'/api/folder-files':recent?'/api/recent-files':'/api/files',isFolder?{path:$('files-dir').value.trim()}:undefined);
    savedFiles=data.files;savedListingRoot=isFolder?data.root:root;
    renamedSelection=new Set(recent?data.selected:[]);savedAnchor=null;
    if(recent)for(const index of renamedSelection){
      const file=savedFiles[index], key=file && savedKey(file);
      if(key && footeredFiles.has(key) && footeredFiles.get(key)!==data.downloadBatch)footeredFiles.delete(key);
    }
    if(recent)for(const i of data.footered??[]){
      const file=savedFiles[i];if(file)footeredFiles.set(savedKey(file),data.downloadBatch);
    }
    $('rename-filter').value='';
    $('rename-panel').hidden=false;$('rename-results').replaceChildren();
    $('rename-status').textContent=recent
      ? data.selected.length?`今回取得した${data.selected.length}件を選択しました。フッターを追加するか、日付を付けられます。`:'今回取得したPDFはありません。'
      : isFolder?`${data.root}：${savedFiles.length}件のPDFがあります。`:savedFiles.length?`${savedFiles.length}件のPDFがあります。`:'保存済みPDFがありません。';
    $('rename-heading').focus();
  } catch(e){$('rename-status').textContent=e.message;}
  finally {finishSavedOperation();}
}
$('finish-recent').addEventListener('click',()=>loadSaved('recent'));
$('load-recent').addEventListener('click',()=>loadSaved('recent'));
$('load-files').addEventListener('click',()=>loadSaved('saved'));
$('load-folder').addEventListener('click',()=>loadSaved('folder'));

$('rename-start').addEventListener('click',async()=>{
  if(!beginSavedOperation())return;
  const mode=document.querySelector('input[name=date-action]:checked').value;
  const indices=[...renamedSelection].sort((a,b)=>a-b);
  const originals=indices.map(i=>savedFiles[i]);
  $('rename-status').textContent=mode==='copy'?'コピーを作成しています…':'ファイル名を変更しています…';
  try {
    const data=await api('/api/rename',{indices,date:$('rename-date').value,mode});
    const labels={created:'コピーを作成',renamed:'変更',skipped:'変更不要',copied:'変更（元の名前も残っています）',failed:'失敗'};
    displaySavedResults(data.results,labels);
    const failures=data.results.filter(x=>x.status==='failed').length;
    $('rename-status').textContent=`${data.results.length}件を処理しました。失敗 ${failures}件。`;
    const retryPaths=new Set();
    data.results.forEach((r,i)=>{
      const old=originals[i];
      if(r.status==='failed'&&old)retryPaths.add(old.path);
      if(old&&r.path&&footeredFiles.has(savedKey(old)))footeredFiles.set(savedKey({path:r.path}),footeredFiles.get(savedKey(old)));
    });
    savedFiles=data.files;
    renamedSelection=new Set(savedFiles.flatMap((f,i)=>retryPaths.has(f.path)?[i]:[]));savedAnchor=null;
  } catch(e){$('rename-status').textContent=e.message;}
  finally {finishSavedOperation();}
});

$('filename-footer').addEventListener('click',async()=>{
  if(!beginSavedOperation())return;
  const indices=footerIndices();
  $('rename-status').textContent='フッターを追加しています…';
  let canDate=false;
  try {
    const data=await api('/api/footer',{indices});
    displaySavedResults(data.results,{added:'追加',failed:'失敗'});
    const added=data.results.filter(x=>x.status==='added').length;
    const failed=data.results.length-added;
    data.results.forEach((r,i)=>{
      const file=savedFiles[indices[i]];
      if(file&&r.status==='added')footeredFiles.set(savedKey(file),current?.downloadBatch);
    });
    canDate=added>0&&failed===0;
    $('rename-status').textContent=`フッター ${added}件を追加、失敗 ${failed}件。${canDate?' 選択はそのままです。続けて演習日を指定できます。':''}`;
  } catch(e){$('rename-status').textContent=e.message;}
  finally {finishSavedOperation();}
  if(canDate)$('rename-date').focus();
});
