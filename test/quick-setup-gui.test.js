import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {createGuiServer} from '../src/gui-server.js';
import {questionKey} from '../src/daimon.js';

test('quick button filters fresh open list, runs once and dates only the new readable footered PDFs', {timeout:55000}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'quick-e2e-data-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const browser = await chromium.launch(process.env.CHROME_CI?{channel:'chrome'}:{});
  t.after(() => browser.close());
  const context = await browser.newContext();
  const pdf = await PDFDocument.create();
  pdf.addPage([300,400]).drawText('Synthetic PDF for ordinary UI test');
  const bytes = Buffer.from(await pdf.save());
  const requests = [];
  const request = {get:async url => {
    requests.push(new URL(url).searchParams.get('daimonId'));
    return {ok:()=>true,body:async()=>bytes};
  }};
  const base='/TGT/OPCTTS/OPCTTS_Student/';
  const category='大問別演習 数学 架空';
  const questions = [
    ['q1','Under','1','79.5％'],
    ['q2','Exactly','1','80%'],
    ['q3','Unpracticed','-','-%'],
    ['q4','Unknown','不明','-%'],
    ['q5','PreviouslySaved','1','42%'],
    ['q6','Over','1','85%']
  ];
  await context.route('https://pos.toshin.com/**', async route => {
    const u=new URL(route.request().url());
    let body;
    if(u.pathname.endsWith('PosApplication.aspx')) body=`<iframe src="${base}EnshuKaishi?set=fixture"></iframe>`;
    else if(u.pathname.endsWith('EnshuKaishi')){
      const rows=questions.map(([id,title,count,score],i)=>`<li class="questions-item"><h4><span class="flag"><small>${i+1}</small></span><span class="questions-item-title">${title}</span></h4><label class="checkbox"><input class="chkDaimon" type="checkbox" value="${id}"></label><dl><dt>演習回数</dt><dd>${count}</dd></dl><dl><dt>最高得点率</dt><dd>${score}</dd></dl></li>`).join('');
      body=`<a href="DaimonBunyabetsuTop?enshuSetId=fixture">戻る</a><h3>数 ${category}</h3><ul>${rows}</ul><button onclick="window.open('MondaiKaitoInsatsu?EnshuSetId=fixture&DaimonId='+document.querySelector('.chkDaimon:checked').value)">問題・解答用紙 印刷</button>`;
    } else if(u.pathname.endsWith('MondaiKaitoInsatsu')){
      const id=u.searchParams.get('DaimonId');
      assert.ok(questions.some(q=>q[0]===id));
      body=`<a href="Contents/GetMondaiPdf?daimonId=${id}">PDF</a>`;
    } else throw new Error('Unexpected local fixture navigation');
    await route.fulfill({contentType:'text/html; charset=utf-8',body});
  });
  const output=path.join('output','数学',category);
  const oldPath=path.join(output,'05-PreviouslySaved.pdf');
  const old={key:questionKey('fixture','q5'),title:'PreviouslySaved',number:'5',subject:'数学',category,path:oldPath,savedAt:'2026-12-01T00:00:00.000Z'};
  await mkdir(path.join(dir,output),{recursive:true});
  await writeFile(path.join(dir,oldPath),bytes);
  const manifest=path.join(dir,'daimon-manifest.json');
  await writeFile(manifest,JSON.stringify({version:1,items:[old]}));
  const pos=await context.newPage();
  await pos.goto('https://pos.toshin.com/SSO1/SSOMenu/PosApplication.aspx');
  const {server,url}=await createGuiServer({context,dir,request});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const gui=await context.newPage();
  const quickCalls=[];
  await gui.route('**/api/quick-run', async route=>{
    assert.equal(route.request().method(),'POST');
    quickCalls.push(route.request().postDataJSON());
    await route.continue();
  });
  await gui.goto(url);
  await gui.locator('#quick-mode').selectOption('percent');
  await gui.locator('#save-defaults').click();
  await gui.getByText('既定の取得条件を保存しました。').waitFor();
  await gui.reload();
  await gui.waitForFunction(()=>document.querySelector('#quick-mode').value==='percent');
  assert.equal(await gui.locator('#quick-max-score').inputValue(),'80');
  assert.equal(await gui.getByRole('radio',{name:'未演習＋演習済み',exact:true}).isChecked(),true);
  assert.equal(await gui.getByRole('spinbutton',{name:'最大取得件数'}).inputValue(),'');
  await gui.locator('#quick-date').fill('2026-12-17');
  const run=gui.locator('#quick-run');
  assert.equal(await run.isEnabled(),true);
  await run.evaluate(el=>{el.click();el.click();});
  await gui.waitForFunction(()=>document.querySelector('#quick-status')?.textContent.includes('ワンボタン処理が完了しました'),null,{timeout:20000});
  assert.equal(quickCalls.length,1);
  assert.equal(Number(quickCalls[0].maxScore),80);
  assert.equal(quickCalls[0].practiceMode,'mixed');
  assert.equal(quickCalls[0].limit,null);
  assert.equal(quickCalls[0].date,'2026-12-17');
  assert.deepEqual(requests.sort(),['q1','q3']);
  assert.deepEqual((await readdir(path.join(dir,output))).sort(),['05-PreviouslySaved.pdf','20261217-01-Under.pdf','20261217-03-Unpracticed.pdf']);
  assert.deepEqual(await readFile(path.join(dir,oldPath)),bytes);
  const history=JSON.parse(await readFile(manifest,'utf8')).items;
  assert.equal(history.length,3);
  if(process.env.TOSHIN_QUICK_SCREENSHOT)
    await gui.locator('#quick').screenshot({path:process.env.TOSHIN_QUICK_SCREENSHOT});
  await gui.setViewportSize({width:390,height:844});
  assert.ok(await gui.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  assert.deepEqual(history.find(x=>x.key===old.key),old);
  for(const [id,basename] of [['q1','01-Under.pdf'],['q3','03-Unpracticed.pdf']]){
    const expected=path.join(output,'20261217-'+basename);
    assert.equal(history.find(x=>x.key===questionKey('fixture',id))?.path,expected);
    const final=path.join(dir,expected);
    assert.ok((await PDFDocument.load(await readFile(final))).getPageCount()>0);
    let text;
    try {text=(await promisify(execFile)(process.env.PDFTOTEXT || 'pdftotext',[final,'-'])).stdout;}
    catch(e){if(e.code!=='ENOENT')throw e;t.diagnostic('pdftotext not installed; verified PDF bytes and paths instead');}
    if(text!==undefined){
      assert.ok(text.includes(basename),'printed footer contains original filename');
      assert.ok(!text.includes('20261217'),'footer must precede date rename');
    }
  }
  await gui.locator('#finish-recent').click();
  await gui.getByText(/今回取得した2件を選択しました/).waitFor();
  assert.equal(await gui.locator('#saved-files input:checked').count(),2);
  assert.equal(await gui.locator('#filename-footer').isDisabled(),true);
  // The rows are intentionally not ID- or score-sorted: follow the actual POS display order.
  questions.push(['q9','PracticedInOrder','2','70%'],['q8','NextUnpracticed','0回','-%'],
    ['q7','AfterFirstUnpracticed','0','-%']);
  await pos.reload();
  requests.length=0;
  const cap=gui.getByRole('spinbutton',{name:'最大取得件数'});
  await gui.getByRole('radio',{name:'未演習のみ',exact:true}).check();
  assert.equal(await gui.locator('#quick-max-score').isDisabled(),true);
  await cap.fill('1.5');
  assert.equal(await cap.evaluate(el=>el.validity.stepMismatch),true);
  await cap.fill('1');
  await run.click();
  await gui.waitForFunction(()=>document.querySelector('#quick-status')?.textContent.includes('日付付き 1件、スキップ 1件'),null,{timeout:20000});
  assert.deepEqual(quickCalls.at(-1),{colors:null,practiceMode:'unpracticed',maxScore:null,limit:1,date:'2026-12-17'});
  assert.deepEqual(requests,['q8'],'skip saved q3 without consuming the cap; ignore practiced q9 and stop before q7');

  requests.length=0;
  await gui.getByRole('radio',{name:'未演習＋演習済み',exact:true}).check();
  assert.equal(await gui.locator('#quick-max-score').isEnabled(),true);
  await cap.fill('2');
  await run.click();
  await gui.waitForFunction(()=>document.querySelector('#quick-status')?.textContent.includes('日付付き 2件、スキップ 4件'),null,{timeout:20000});
  assert.deepEqual(requests,['q9','q7'],'mixed mode still uses POS display order, not category, ID or score priority');
  assert.deepEqual(await readFile(path.join(dir,oldPath)),bytes);


});
