import http from 'node:http';
import { PDFDocument } from 'pdf-lib';
import { addFilenameFooter } from './pdf-transform.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { collectOne, inferSubject, listQuestions, readState } from './daimon.js';
import { collectYear, listYears, openYearList, readYearState } from './year.js';
import { copySaved, dateFolderFile, datePrefix, listFolder, listSaved, renameSaved } from './rename-files.js';
import { openCategoryList, listCategories, enterCategory, returnToCategories } from './categories.js';
import { openRequiredList, listRequiredCategories, enterRequiredCategory, returnToRequired } from './required.js';
import { retryTransient } from './retry.js';
import { matchesQuestionOptions } from './score-filter.js';

const staticDir = fileURLToPath(new URL('../gui/', import.meta.url));
const assets = {'/': ['index.html','text/html; charset=utf-8'], '/app.js':['app.js','text/javascript; charset=utf-8'], '/style.css':['style.css','text/css; charset=utf-8'], '/score-filter.js':['../src/score-filter.js','text/javascript; charset=utf-8']};
const response = (res, status, data) => { res.writeHead(status, {'content-type':'application/json; charset=utf-8', 'cache-control':'no-store'}); res.end(JSON.stringify(data)); };
async function readJson(req) {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 100000) throw Error('request too large'); }
  return JSON.parse(body || '{}');
}
function getPosPage(context) {
  return context.pages().find(p => /\/SSO1\/SSOMenu\/(StudentMenu|PosApplication)\.aspx/i.test(p.url())) ||
    context.pages().find(p => p.url().startsWith('https://pos.toshin.com/'));
}
export async function createGuiServer({context, dir, request}) {
  const settingsDir=dir;
  const defaultsPath=path.join(dir,'score-defaults.json');
  const validColors=value=>value===null || (Array.isArray(value) && value.every(c=>['red','yellow','blue'].includes(c)));
  const validDefaults=d=>d && validColors(d.colors) && ['mixed','practiced','unpracticed'].includes(d.practiceMode)
    && (d.maxScore===null || (Number.isFinite(d.maxScore) && d.maxScore>=0 && d.maxScore<=101));
  let defaults={colors:['red','yellow'],practiceMode:'mixed',maxScore:80};
  try {
    const saved=JSON.parse(await readFile(defaultsPath,'utf8'));
    if(validDefaults(saved))defaults=saved;
  } catch(e){if(e.code!=='ENOENT')console.warn('取得条件を復元できません');}
  let knownDirs=[await realpath(dir).catch(()=>path.resolve(dir))];
  try {const settings=JSON.parse(await readFile(path.join(settingsDir,'gui-settings.json'),'utf8'));if(Array.isArray(settings.knownDirs))knownDirs.push(...settings.knownDirs.filter(x=>typeof x==='string' && path.isAbsolute(x)));if(typeof settings.dataDir==='string' && (await stat(settings.dataDir)).isDirectory())dir=await realpath(settings.dataDir);} catch {}
  knownDirs=[...new Set([...knownDirs,path.resolve(dir)])];
  const token = randomBytes(32).toString('hex');
  const state = { mode:null, items:[], frame:null, page:null, subject:null, setId:null, category:null, busy:false,
    cancelRequested:false, reviewOnly:false, revision:0, resumeIndices:[], resumeOptions:null, quick:null, status:'POSにログインしてから、年度別または大問別の候補を読み込んでください。', progress:[], counts:null };
  let savedFiles=[], filesRoot=null, recentFiles=[], recentFootered=[], downloadBatch=0;
  async function readSelectedFiles() {
    const tracked=await listSaved(dir);
    if(!filesRoot)return tracked.map(f=>({...f,tracked:true}));
    const map=new Map();
    for(const root of knownDirs)for(const file of await listSaved(root)) {
      const key=path.resolve(root,file.path), owners=map.get(key)||[];owners.push({dir:root,path:file.path});map.set(key,owners);
    }
    return (await listFolder(filesRoot)).map(f=>({...f,owners:map.get(path.resolve(filesRoot,f.path))||[]}));
  }
  const sendStatus = () => ({ defaults, mode:state.mode, items:state.items.map((x,i)=>({index:i, title:state.mode==='year' ? `${x.round} / ${x.subject}` : ['categories','required'].includes(state.mode) ? `${x.typeName ? x.typeName + ' / ' : ''}${x.subject.name} / ${x.title}` : `${x.number} - ${x.title}`, subject:state.mode==='year' ? x.subject : ['categories','required'].includes(state.mode) ? x.subject.name : state.mode==='category-questions' ? x.categoryInfo.subject.name : state.subject, scoreRate:['daimon','required-items','category-questions'].includes(state.mode) ? x.scoreRate : null, scoreColor:x.scoreColor, practiceCount:x.practiceCount ?? null, category:state.mode==='category-questions' ? x.categoryInfo.title : null})),
    subject:state.subject, category:state.category, reviewOnly:state.reviewOnly, revision:state.revision, resumeIndices:state.resumeIndices, resumeOptions:state.resumeOptions, quick:state.quick, downloadBatch, busy:state.busy, status:state.status, progress:state.progress, counts:state.counts, dataDir:dir,outputDir:path.join(dir,'output') });
  const reset = () => { state.revision++;state.resumeIndices=[];state.resumeOptions=null;state.quick=null;state.items=[];state.mode=null;state.frame=null;state.page=null;state.subject=null;state.reviewOnly=false;state.counts=null;state.progress=[]; };
  async function discover(mode, resume=false) {
    reset(); state.busy=true; state.status='候補を読み込んでいます…';
    try {
      const page = getPosPage(context); if (!page) throw Error('専用ブラウザでPOSにログインしてください。');
      state.page=page;
      if (mode==='year') {
        const frame=await openYearList(page); const items=await listYears(frame);
        if (!items.length) throw Error('年度別の候補が見つかりません。');
        state.mode=mode; state.frame=frame; state.items=items;
        if(resume) {
          let report;
          try {report=JSON.parse(await readFile(path.join(dir,'bulk-year-report.json'),'utf8'));}
          catch(e) {if(e.code==='ENOENT')throw Error('再開できる履歴がありません');throw e;}
          if(report.mode!=='year' || !Array.isArray(report.categories) || !report.categories.length)throw Error('再開できる履歴がありません');
          state.resumeIndices=report.categories.map(saved=>{
            const matches=items.flatMap((item,i)=>item.round===saved.round && item.subject===saved.subject ? [i] : []);
            if(matches.length!==1)throw Error('前回の年度・科目を確認できません');return matches[0];
          });
          if(new Set(state.resumeIndices).size!==state.resumeIndices.length)throw Error('前回の年度・科目を確認できません');
        }
      } else if(mode==='daimon' || mode==='required-items') {
        const frame=page.frames().find(f=>{try {const u=new URL(f.url());return u.protocol==='https:' && u.hostname==='pos.toshin.com' && /\/EnshuKaishi\/?$/.test(u.pathname);} catch{return false;}});
        if (!frame) throw Error(mode==='daimon' ? 'POSで大問別の分野を開いてください。' : 'POSで正解必須問題の分野を開いてください。');
        const links=frame.locator(mode==='daimon' ? 'a[href*="DaimonBunyabetsuTop"]' : 'a[href*="CorrectAnswerRequiredFukushuTop"]');
        if (!await links.count()) throw Error(mode==='daimon' ? '大問別の分野を開いてください。' : '正解必須問題の分野を開いてください。');
        const back=await links.first().getAttribute('href');
        const setId=back && new URL(back,frame.url()).searchParams.get('enshuSetId');
        const category=(await frame.locator('h3').first().innerText()).replace(/^\s*[英国数理社情]\s*/, '').trim();
        const items=await listQuestions(frame);
        if (!setId || !items.length || items.some(x=>!x.id || !x.title || !/^\d+$/.test(x.number))) throw Error('問題一覧を確認できません。');
        state.mode=mode;state.frame=frame;state.setId=setId;state.category=category;state.subject=mode==='required-items' ? category.split(/[\s　]+/)[0] : inferSubject(category);state.items=items.map(x=>({...x,category}));
      } else if(mode==='required') {
        const frame=await openRequiredList(page);const items=await listRequiredCategories(frame);
        if(!items.length)throw Error('正解必須問題の分野が見つかりません');
        state.mode=mode;state.frame=frame;state.items=items;
      } else if(mode==='categories') {
        state.status='科目と分野を読み込んでいます…';
        const frame=await openCategoryList(page);const items=await listCategories(frame);
        state.mode=mode;state.frame=frame;state.items=items;
        if(resume) {
          let report;
          try {report=JSON.parse(await readFile(path.join(dir,'bulk-categories-report.json'),'utf8'));}
          catch(e) {if(e.code==='ENOENT')throw Error('再開できる履歴がありません');throw e;}
          if(report.mode!=='categories' || !Array.isArray(report.categories) || !report.categories.length)throw Error('再開できる履歴がありません');
          state.reviewOnly=report.reviewOnly===true;
          const saved=report.options;
          const maxScore=saved?.maxScore;
          state.resumeOptions={...(saved?.colors && validColors(saved.colors)?{colors:saved.colors}:{}),maxScore:typeof maxScore==='number' && Number.isFinite(maxScore) && maxScore>=0 && maxScore<=101?maxScore:null,
            includeUnpracticed:saved?.includeUnpracticed!==false, force:false, legacy:!saved};
          state.resumeIndices=report.categories.map(saved=>{
            const matches=items.flatMap((item,i)=>item.subject.name===saved.subject && item.title===saved.title ? [i] : []);
            if(matches.length!==1)throw Error('前回の分野を確認できません');return matches[0];
          });
          if(new Set(state.resumeIndices).size!==state.resumeIndices.length)throw Error('前回の分野を確認できません');
        }
      } else throw Error('取得方法が不正です。');
      state.status=resume ? `前回の${state.resumeIndices.length}${mode==='year'?'件':'分野'}を選択しました。保存済みはスキップします。${state.resumeOptions?.legacy?' 前回の得点率条件は記録されていません。条件を確認してください。':''}` : state.subject===null && mode==='daimon' ? '科目を判別できません。科目名を入力してください。' : `${state.items.length}件の候補を読み込みました。`;
    } catch(e) { reset();state.status=e.message && /^(専用ブラウザ|POSで|大問別|正解必須|問題一覧|年度別の候補|再開できる|前回の分野|前回の年度)/.test(e.message) ? e.message : '候補を読み込めません。ログイン状態と画面を確認してください。'; }
    finally {state.busy=false;}
  }
  async function loadCategoryQuestions(indices) {
    const mode=state.mode, categories=indices.map(i=>state.items[i]), items=[];
    state.busy=true;state.cancelRequested=false;state.counts=null;state.progress=[];
    try {
      for(const category of categories) {
        if(state.cancelRequested)break;
        state.status=`問題一覧を読み込み中: ${category.title}`;
        if(mode==='required')await enterRequiredCategory(state.frame,category);else await enterCategory(state.frame,category);
        const questions=await listQuestions(state.frame);
        if(!questions.length || questions.some(q=>!q.id || !q.title || !/^\d+$/.test(q.number)))throw Error('問題一覧を確認できません');
        for(const question of questions)items.push({...question,categoryInfo:category});
        if(mode==='required')await returnToRequired(state.frame);else await returnToCategories(state.frame);
      }
      if(state.cancelRequested) {state.status='問題一覧の読み込みを中止しました。';return;}
      state.parentMode=mode;state.mode='category-questions';state.items=items;state.subject=null;state.revision++;
      state.status=`${categories.length}分野、${items.length}問を読み込みました。`;
    } catch {state.status='問題一覧を読み込めません。POS画面を確認して、もう一度分野を読み込んでください。';}
    finally {state.busy=false;}
  }
  async function processSelectedQuestions(indices, options) {
    const history=await readState(dir), groups=new Map();
    for(const index of indices) {
      const item=state.items[index], key=JSON.stringify([item.categoryInfo.type || '',item.categoryInfo.setId]);
      if(!groups.has(key))groups.set(key,{category:item.categoryInfo,items:[]});
      groups.get(key).items.push(item);
    }
    for(const {category,items} of groups.values()) {
      if(state.cancelRequested)break;
      state.status=`取得中: ${category.title}`;
      try {
        if(state.parentMode==='required')await enterRequiredCategory(state.frame,category);else await enterCategory(state.frame,category);
        const current=await listQuestions(state.frame);
        for(const item of items) {
          if(state.cancelRequested)break;
          const fresh=current[item.index-1];
          if(!fresh || fresh.id!==item.id || fresh.title!==item.title)throw Error('問題一覧が変更されました');
          if(!matchesQuestionOptions(fresh,options)) {state.counts.remaining--;continue;}
          const subject=inferSubject(category.title)||category.subject.name;
          const categoryName=category.typeName ? `正解必須問題 ${category.typeName} ${category.title}` : category.title;
          const result=await download(category.title+" / "+item.title, ()=>collectOne({page:state.page,frame:state.frame,item:{...fresh,category:categoryName},setId:category.setId,subject,dir,state:history,force:options.force,footer:options.footer,onSaved:file=>recentFiles.push(file),...(request ? {request} : {})}));
          state.counts[result]++;state.counts.remaining--;if(result!=='failed')state.progress.push(`${result==='saved'?'保存':'スキップ'}: ${item.title}`);
          if(state.progress.length>200)state.progress.shift();
          if(result!=='skipped')await new Promise(resolve=>setTimeout(resolve,2000));
        }
        if(state.parentMode==='required')await returnToRequired(state.frame);else await returnToCategories(state.frame);
      } catch(e) {if(!state.cancelRequested){state.counts.failed++;state.progress.push(`失敗: ${category.title}。処理を中断しました。`);}break;}
    }
  }
  async function saveBulkReport(mode, categories, completed, options) {
    const target=path.join(dir,`bulk-${mode}-report.json`), temp=target+'.tmp';
    await writeFile(temp,JSON.stringify({mode,categories,completed,reviewOnly:state.reviewOnly,options,counts:state.counts,progress:state.progress,updatedAt:new Date().toISOString()},null,2)+'\n',{mode:0o600});
    await rename(temp,target);
  }
  function keepAwake() {
    if(process.platform!=='darwin')return null;
    const child=spawn('/usr/bin/caffeinate',['-i','-w',String(process.pid)],{stdio:'ignore'});
    child.on('error',()=>state.progress.push('Macのスリープ防止を開始できませんでした。'));
    return child;
  }
  async function download(label, fn) {
    try {
      return await withRetries(fn);
    } catch (error) {
      // Only continue for failures isolated to a verified print page or PDF.
      if (!['PDFリンクが見つかりません','PDFリンクがありません','PDFを変換できません'].includes(error.message)) throw error;
      state.progress.push(`失敗: ${label}（${error.message}）`);
      return 'failed';
    }
  }
  async function withRetries(fn) {
    return retryTransient(fn,{
      cancelled:()=>state.cancelRequested,
      sleep:async ms=>{for(let left=ms;left>0&&!state.cancelRequested;left-=1000)await new Promise(resolve=>setTimeout(resolve,Math.min(left,1000)));},
      onRetry:(status,attempt,delay)=>{state.status=`HTTP ${status}: ${Math.ceil(delay/1000)}秒待って再試行します（${attempt}/2）。`;}
    });
  }
  async function processCategories(indices, reviewOnly, force, footer, colors, maxScore, includeUnpracticed) {
    const selected=indices.map(i=>state.items[i]); let completed=0;
    const options={reviewOnly,colors,maxScore,includeUnpracticed};
    const history=await readState(dir);
    if(state.mode==='categories')await saveBulkReport('categories',selected.map(x=>({subject:x.subject.name,title:x.title})),completed,options);
    for(const category of selected) {
      if(state.cancelRequested)break;
      state.status=`分野 ${completed+1}/${selected.length}: ${category.title}`;
      try {
        if(state.mode==='required')await enterRequiredCategory(state.frame,category);else await enterCategory(state.frame,category);
        const subject=inferSubject(category.title) || category.subject.name;
        if(!subject)throw Error('科目を判別できません');
        const items=await listQuestions(state.frame);
        if(!items.length || items.some(x=>!x.id || !x.title || !/^\d+$/.test(x.number)))throw Error('問題一覧を確認できません');
        const eligible=items.filter(q=>matchesQuestionOptions(q,options));
        if(reviewOnly){
          state.progress.push(`80%以上・未判定を除外: ${items.length-eligible.length}件（${category.title}）`);
          if(state.progress.length>200)state.progress.shift();
        }
        for(const item of eligible) {
          if(state.cancelRequested)break;
          const result=await download(category.title+" / "+item.title, ()=>collectOne({page:state.page,frame:state.frame,item:{...item,category:category.typeName ? `正解必須問題 ${category.typeName} ${category.title}` : category.title},setId:category.setId,subject,dir,state:history,force,footer,onSaved: file=>recentFiles.push(file),...(request ? {request} : {})}));
          state.counts[result]++;
          if(result!=='failed')state.progress.push(`${result==='saved'?'保存':'スキップ'}: ${item.title}`);
          if(state.progress.length>200)state.progress.shift();
          if(state.mode==='categories')await saveBulkReport('categories',selected.map(x=>({subject:x.subject.name,title:x.title})),completed,options);
          if(result!=='skipped')await new Promise(resolve=>setTimeout(resolve,2000));
        }
        if(state.mode==='required')await returnToRequired(state.frame);else await returnToCategories(state.frame);
        if(state.cancelRequested)break;
        completed++;state.counts.remaining--;
        if(state.mode==='categories')await saveBulkReport('categories',selected.map(x=>({subject:x.subject.name,title:x.title})),completed,options);
        if(completed<selected.length)await new Promise(resolve=>setTimeout(resolve,1500));
      } catch(e) {
        if(state.cancelRequested)break;
        state.counts.failed++;
        const code=/^HTTP (\d{3})$/.exec(e.message)?.[1];
        state.progress.push(`失敗: ${category.title}${code ? ` (HTTP ${code})` : ''}。処理を中断しました。`);
        if(state.mode==='categories')await saveBulkReport('categories',selected.map(x=>({subject:x.subject.name,title:x.title})),completed,options).catch(()=>{});
        break;
      }
    }
    if(state.mode==='categories')await saveBulkReport('categories',selected.map(x=>({subject:x.subject.name,title:x.title})),completed,options).catch(()=>{});
  }
  // A quick run only dates files that this run just created with its footer.
  async function finishQuickRun(date) {
    const report=state.quick;
    report.downloaded=recentFiles.length;recentFootered=[...recentFiles];
    if(!state.cancelRequested)for(const relative of [...recentFiles]){
      if(state.cancelRequested)break;
      state.status=`演習日をファイル名に付けています（${report.dated}/${report.downloaded}）…`;
      try {
        const result=await renameSaved(dir,relative,date);
        recentFiles=recentFiles.map(file=>file===relative?result.path:file);
        recentFootered=recentFootered.map(file=>file===relative?result.path:file);
        report.dated++;
        if(result.status==='copied')report.warnings++;
        state.progress.push(`日付付き: ${path.basename(result.path)}`);
      } catch(e) {
        report.failed++;
        state.progress.push(`日付を付けられませんでした: ${path.basename(relative)}${e.message==='同名のファイルが既にあります'?'（同名のファイルが既にあります）':''}`);
      }
      if(state.progress.length>200)state.progress.shift();
    }
    report.failed+=state.counts.failed;
    report.skipped=state.counts.skipped;
    report.stage=state.cancelRequested?'cancelled':report.failed || report.warnings?'partial':'complete';
    report.message=report.stage==='cancelled'?'ワンボタン処理を停止しました。保存済みの新規PDFは「今回取得したPDFを確認して整える」から開けます。':
      report.stage==='partial'?`日付付き ${report.dated}件、失敗 ${report.failed}件${report.warnings?`、元ファイルも残ったもの ${report.warnings}件`:''}。取得状況を確認してください。`:
      `ワンボタン処理が完了しました。日付付き ${report.dated}件、スキップ ${report.skipped}件。`;
  }
  async function quickRun(date, {colors,maxScore,practiceMode,limit}) {
    const options={colors,maxScore,includeUnpracticed:practiceMode!=='practiced',onlyUnpracticed:practiceMode==='unpracticed',requirePracticed:practiceMode==='practiced'};
    await discover('daimon');
    state.quick={stage:'selecting',date,downloaded:0,dated:0,skipped:0,failed:0,warnings:0,message:state.status};
    if(state.mode!=='daimon'){
      state.quick.stage='failed';
      return;
    }
    if(!state.subject){
      state.quick.stage='failed';
      state.quick.message='科目を判別できません。この分野は通常の手順で科目名を入力して取得してください。';
      return;
    }
    const indices=state.items.flatMap((item,i)=>matchesQuestionOptions(item,options)?[i]:[]);
    if(!indices.length){
      state.quick.stage='complete';
      state.quick.message='条件に合う問題がありませんでした。既存PDFには触れていません。';
      return;
    }
    state.quick.stage='downloading';
    state.quick.message=limit===null?`条件に合う${indices.length}件を確認します。既存PDFはスキップします。`:
      `POSの表示順に、新しいPDFを最大${limit}件取得します。既存PDFは件数に含めません。`;
    await processItems(indices,state.subject,{footer:true,...options,quickDate:date,quickLimit:limit});
  }
  async function processItems(indices, subject, {reviewOnly=false,force=false,footer=false,colors=null,maxScore=null,includeUnpracticed=true,onlyUnpracticed=false,requirePracticed=false,quickDate=null,quickLimit=null}={}) {
    recentFiles=[];recentFootered=[];downloadBatch++;state.reviewOnly=reviewOnly;state.cancelRequested=false;state.busy=true;state.progress=[]; state.counts={saved:0,skipped:0,failed:0,remaining:indices.length};
    state.status='取得中です。POSの操作を終えるまでこの画面を開いたままにしてください。';
    let initial = []; const awake=keepAwake();
    try {
      if(['categories','required'].includes(state.mode)) {await processCategories(indices,reviewOnly,force,footer,colors,maxScore,includeUnpracticed);return;}
      if(state.mode==='category-questions') {await processSelectedQuestions(indices,{force,footer,colors,maxScore,includeUnpracticed});return;}
      if(['daimon','required-items'].includes(state.mode)){
        initial=await listQuestions(state.frame);
        for(const item of state.items){
          const fresh=initial[item.index-1];
          if(fresh?.id===item.id && fresh.title===item.title)
            Object.assign(item,{scoreColor:fresh.scoreColor,scoreRate:fresh.scoreRate,practiceCount:fresh.practiceCount});
        }
      }
      const savedState=state.mode==='year' ? await readYearState(dir) : await readState(dir);
      const yearSelections=state.mode==='year' ? indices.map(i=>({round:state.items[i].round,subject:state.items[i].subject})) : null;
      if(yearSelections)await saveBulkReport('year',yearSelections,0);
      for(const index of indices) {
        if(state.cancelRequested)break;
        const item=state.items[index];
        try {
          if(['daimon','required-items'].includes(state.mode)){
            const fresh=initial[item.index-1];
            if(!fresh || fresh.id!==item.id || fresh.title!==item.title)throw Error('問題一覧が変更されました');
            if(!matchesQuestionOptions(fresh,{reviewOnly,colors,maxScore,includeUnpracticed,onlyUnpracticed,requirePracticed})){
              state.counts.skipped++;state.counts.remaining--;
              state.progress.push(`条件が変わったため対象外: ${item.title}`);
              continue;
            }
          }
          const result=await download(state.mode==='year'?item.round+' / '+item.subject:item.title, ()=>state.mode==='year' ? collectYear({page:state.page,frame:state.frame,item,dir,state:savedState,force,footer,onSaved: file=>recentFiles.push(file),...(request ? {request} : {})}) :
            collectOne({page:state.page,frame:state.frame,item,setId:state.setId,subject,dir,state:savedState,force,footer,onSaved: file=>recentFiles.push(file),...(request ? {request} : {})}));
          state.counts[result]++; state.counts.remaining--;
          if(result!=='failed')state.progress.push(`${result==='saved'?'保存':'スキップ'}: ${state.mode==='year'?`${item.round} / ${item.subject}`:item.title}`);
          if(yearSelections)await saveBulkReport('year',yearSelections,state.counts.saved+state.counts.skipped);
        } catch(e) {
          if(state.cancelRequested)break;
          state.counts.failed++;state.counts.remaining--;
          const code=/^HTTP (\d{3})$/.exec(e.message)?.[1];
          state.progress.push(`失敗: ${state.mode==='year'?`${item.round} / ${item.subject}`:item.title}${code ? ` (HTTP ${code})` : ''}`);
          if(yearSelections)await saveBulkReport('year',yearSelections,state.counts.saved+state.counts.skipped).catch(()=>{});
          break;
        }
        if(quickLimit!==null && state.counts.saved>=quickLimit){
          state.counts.remaining=0;
          break;
        }
        if(/^(保存|失敗):/.test(state.progress.at(-1))) await new Promise(resolve=>setTimeout(resolve,2000));
      }
    } catch {state.counts.failed++;state.progress.push('処理を開始できません。画面と保存先を確認してください。');}
    finally {
      if(['daimon','required-items'].includes(state.mode) && initial.length) {
        try { for(let i=0;i<initial.length;i++) {const box=state.frame.locator('input.chkDaimon').nth(i); if(await box.isChecked()!==initial[i].checked) await state.frame.locator('li.questions-item').nth(i).locator('label.checkbox').click();} }
        catch {state.progress.push('POS画面の選択状態を復元できませんでした。');}
      }
      if(quickDate)await finishQuickRun(quickDate);
      if(awake)awake.kill();
      state.busy=false;state.status=quickDate?state.quick.message:
        state.counts.failed ? '取得できなかった項目があります。履歴を確認し、再度候補を読み込んでください。' : state.cancelRequested ? '停止しました。保存済みをスキップして再開できます。' : '取得が完了しました。';
    }
  }
  const server=http.createServer(async(req,res)=>{
    const u=new URL(req.url,'http://localhost');
    if(req.method==='GET' && assets[u.pathname]) {
      const [file,type]=assets[u.pathname];
      try { const body=await readFile(path.join(staticDir,file));res.writeHead(200,{'content-type':type,'cache-control':'no-store','content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",'x-content-type-options':'nosniff'});res.end(body); } catch {res.writeHead(500);res.end();} return;
    }
    const supplied=req.headers['x-app-token'];
    if(typeof supplied!=='string' || !/^[a-f0-9]{64}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied),Buffer.from(token))) return response(res,403,{error:'アクセスできません'});
    if(req.method==='GET' && u.pathname==='/api/status') return response(res,200,sendStatus());
    if(req.method==='GET' && ['/api/files','/api/recent-files'].includes(u.pathname)) {
      if(state.busy) return response(res,409,{error:'処理中です'});
      try {filesRoot=null;savedFiles=await readSelectedFiles();return response(res,200,{files:savedFiles,downloadBatch,footered:u.pathname==='/api/recent-files'?savedFiles.flatMap((f,i)=>recentFootered.includes(f.path)?[i]:[]):[],selected:u.pathname==='/api/recent-files'?savedFiles.flatMap((f,i)=>recentFiles.includes(f.path)?[i]:[]):[]});}
      catch {return response(res,500,{error:'保存履歴を読み込めません'});}
    }
    if(req.method!=='POST' || req.headers.origin !== `http://127.0.0.1:${server.address().port}`) return response(res,403,{error:'アクセスできません'});
    if(u.pathname==='/api/cancel' && state.busy) {state.cancelRequested=true;state.status='現在の処理が終わり次第停止します…';return response(res,202,{});}
    if(state.busy) return response(res,409,{error:'処理中です'});
    try {
      const body=await readJson(req);
      const colors=body.colors??null;
      if(!validColors(colors))return response(res,400,{error:'色指定が不正です'});
      if(u.pathname==='/api/score-defaults'){
        if(!validDefaults(body))return response(res,400,{error:'取得条件が不正です'});
        const next={colors,maxScore:body.maxScore,practiceMode:body.practiceMode};
        await writeFile(defaultsPath,JSON.stringify(next),{mode:0o600});
        defaults=next;
        return response(res,200,{});
      }
      if(state.busy) return response(res,409,{error:'処理中です'});
      if(u.pathname==='/api/open-output') {
        if(process.platform!=='darwin')return response(res,400,{error:'この環境ではフォルダを開けません'});
        const folder=path.join(dir,'output');await mkdir(folder,{recursive:true});
        await promisify(execFile)('/usr/bin/open',[folder]);return response(res,200,{});
      }
      if(u.pathname==='/api/choose-folder') {
        if(process.platform!=='darwin')return response(res,400,{error:'フォルダのパスを入力してください'});
        try {const {stdout}=await promisify(execFile)('/usr/bin/osascript',['-e','POSIX path of (choose folder with prompt "フォルダを選択してください")']);return response(res,200,{path:stdout.trim()});}
        catch {return response(res,400,{error:'フォルダ選択をキャンセルしました'});}
      }
      if(u.pathname==='/api/data-dir' || u.pathname==='/api/folder-files') {
        if(typeof body.path!=='string' || !path.isAbsolute(body.path))return response(res,400,{error:'フォルダの絶対パスを指定してください'});
        let selected;
        try {selected=await realpath(body.path);if(!(await stat(selected)).isDirectory())throw Error();}
        catch {return response(res,400,{error:'フォルダが見つかりません'});}
        if(u.pathname==='/api/data-dir') {
          const nextDirs=[...new Set([...knownDirs,selected])];
          try {await writeFile(path.join(settingsDir,'gui-settings.json'),JSON.stringify({dataDir:selected,knownDirs:nextDirs})+'\n',{mode:0o600});}
          catch {return response(res,500,{error:'保存先の設定を書き込めません'});}
          dir=selected;knownDirs=nextDirs;filesRoot=null;savedFiles=[];recentFiles=[];recentFootered=[];state.counts=null;
          state.status='保存先を変更しました。取得履歴は保存先ごとに管理されます。';
          return response(res,200,{dataDir:dir,outputDir:path.join(dir,'output')});
        }
        try {filesRoot=selected;savedFiles=await readSelectedFiles();return response(res,200,{files:savedFiles,root:filesRoot});}
        catch {filesRoot=null;return response(res,500,{error:'フォルダを読み込めません'});}
      }
      if(u.pathname==='/api/discover' && ['year','daimon','categories','required','required-items'].includes(body.mode)) {void discover(body.mode,body.resume===true && ['year','categories'].includes(body.mode));return response(res,202,{});}
      if(u.pathname==='/api/load-questions') {
        if(!['categories','required'].includes(state.mode) || !Array.isArray(body.indices) || !body.indices.length || body.indices.some(i=>!Number.isInteger(i)||i<0||i>=state.items.length) || new Set(body.indices).size!==body.indices.length)return response(res,400,{error:'分野を選択してください'});
        void loadCategoryQuestions(body.indices);return response(res,202,{});
      }
      if(u.pathname==='/api/footer') {
        if(!Array.isArray(body.indices) || !body.indices.length || body.indices.some(i=>!Number.isInteger(i)||i<0||i>=savedFiles.length) || new Set(body.indices).size!==body.indices.length) return response(res,400,{error:'ファイルを選択してください'});
        state.busy=true;const results=[];
        try {
          for(const i of body.indices) {
            const item=savedFiles[i], root=filesRoot || dir;
            let temp;
            try {
              const base=await realpath(root), file=path.resolve(base,item.path), rel=path.relative(base,file);
              if(!rel || rel==='..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel) || !/\.pdf$/i.test(file) || await realpath(file)!==file || !(await lstat(file)).isFile()) throw Error('対象ファイルが見つかりません');
              const bytes=await addFilenameFooter(await readFile(file),path.basename(file),context,PDFDocument);
              temp=path.join(path.dirname(file),`.footer-${randomBytes(12).toString('hex')}.tmp`);
              await writeFile(temp,bytes,{flag:'wx',mode:(await stat(file)).mode & 0o777});
              await rename(temp,file);temp=null;results.push({name:item.name,status:'added'});
            } catch(e) {results.push({name:item.name,status:'failed',error:e.message==='対象ファイルが見つかりません'?e.message:'フッターを追加できませんでした'});}
            finally {if(temp)await unlink(temp).catch(()=>{});}
          }
          return response(res,200,{results});
        } finally {state.busy=false;}
      }
      if(u.pathname==='/api/rename') {
        try {datePrefix(body.date);} catch {return response(res,400,{error:'有効な日付を選択してください'});}
        const mode=body.mode ?? 'rename';
        if(!['rename','copy'].includes(mode))return response(res,400,{error:'操作を選択してください'});
        if(!Array.isArray(body.indices) || !body.indices.length || body.indices.length>savedFiles.length ||
          body.indices.some(i=>!Number.isInteger(i)||i<0||i>=savedFiles.length) || new Set(body.indices).size!==body.indices.length) return response(res,400,{error:'ファイルを選択してください'});
        state.busy=true;const results=[];
        try {
          for(const i of body.indices) {
            const file=savedFiles[i];
            try {const owners=filesRoot?file.owners:[{dir,path:file.path}];
              if(owners.length>1)throw Error('複数の保存履歴が同じファイルを参照しています');
              const result=owners.length ? await (mode==='copy'?copySaved:renameSaved)(owners[0].dir,owners[0].path,body.date) : await dateFolderFile(filesRoot,file.path,body.date,mode);
              if(mode==='rename' && owners.length===1 && path.resolve(owners[0].dir)===path.resolve(dir) && ['renamed','copied'].includes(result.status)){
                recentFiles=recentFiles.map(previous=>previous===owners[0].path?result.path:previous);
                recentFootered=recentFootered.map(previous=>previous===owners[0].path?result.path:previous);
              }
              results.push({name:file.name,status:result.status,path:result.path});}
            catch(e) {results.push({name:file.name,status:'failed',error:/^(同名|対象ファイル|保存履歴|複数の保存履歴)/.test(e.message)?e.message:'変更できませんでした'});}
          }
          savedFiles=await readSelectedFiles();
          return response(res,200,{results,files:savedFiles});
        } finally {state.busy=false;}
      }
      if(u.pathname==='/api/quick-run') {
        try {datePrefix(body.date);} catch {return response(res,400,{error:'有効な演習日を選択してください'});}
        const maxScore=body.maxScore===undefined?80:body.maxScore;
        if(maxScore!==null && (!Number.isFinite(maxScore) || maxScore<0 || maxScore>101))
          return response(res,400,{error:'得点率を0〜101で指定してください'});
        const practiceMode=body.practiceMode ?? (body.includeUnpracticed===false?'practiced':'mixed');
        if(!['unpracticed','mixed','practiced'].includes(practiceMode))
          return response(res,400,{error:'演習状況を選択してください'});
        const limit=body.limit ?? null;
        if(limit!==null && (!Number.isSafeInteger(limit) || limit<1))
          return response(res,400,{error:'最大取得件数は1以上の整数で指定してください'});
        void quickRun(body.date,{colors,maxScore,practiceMode,limit}).catch(()=>{
          state.busy=false;
          state.quick={stage:'failed',message:'ワンボタン処理を完了できませんでした。保存済みPDFと取得状況を確認してください。'};
          state.status=state.quick.message;
        });
        return response(res,202,{});
      }
      if(u.pathname==='/api/start') {
        if(!state.mode || !Array.isArray(body.indices) || !body.indices.length || body.indices.length>state.items.length ||
          body.indices.some(i=>!Number.isInteger(i)||i<0||i>=state.items.length) || new Set(body.indices).size!==body.indices.length) return response(res,400,{error:'対象を選択してください'});
        const subject=state.subject || (typeof body.subject==='string' ? body.subject.trim().slice(0,80) : '');
        if(state.mode==='daimon' && !subject) return response(res,400,{error:'科目名を入力してください'});
        const maxScore=body.maxScore===null || body.maxScore===undefined ? null : body.maxScore;
        if(maxScore!==null && (!Number.isFinite(maxScore) || maxScore<0 || maxScore>101))return response(res,400,{error:'得点率を0〜101で指定してください'});
        const includeUnpracticed=body.includeUnpracticed!==false;
        const reviewOnly=body.reviewOnly===true && ['daimon','categories'].includes(state.mode);
        const indices=['daimon','required-items','category-questions'].includes(state.mode) ? body.indices.filter(i=>matchesQuestionOptions(state.items[i],{reviewOnly,colors,maxScore,includeUnpracticed})) : body.indices;
        if(!indices.length)return response(res,400,{error:'条件に合う問題がありません'});
        state.quick=null;
        void processItems(indices,subject,{reviewOnly,force:body.force===true,footer:body.footer===true,colors,maxScore,includeUnpracticed});return response(res,202,{});
      }
      return response(res,404,{error:'見つかりません'});
    } catch {return response(res,400,{error:'入力を確認してください'});}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {server, url:`http://127.0.0.1:${server.address().port}/#${token}`, state};
}
