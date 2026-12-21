import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
import {PDFDocument} from 'pdf-lib';
import {createGuiServer} from '../src/gui-server.js';

test('Chrome: 80%未満 plus 未演習 selects exactly matching rows and rechecks fresh scores',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'threshold-gui-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_CI?{channel:'chrome'}:{})});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const requests=[];
  const doc=await PDFDocument.create();doc.addPage([300,400]).drawText('synthetic PDF');
  const bytes=Buffer.from(await doc.save());
  const request={get:async(url)=>{requests.push(new URL(url).searchParams.get('daimonId'));return {ok:()=>true,body:async()=>bytes};}};
  const base='/TGT/OPCTTS/OPCTTS_Student/';
  const data=[['７９．５％','１回'],['80%','1'],['88%','2'],['-%','－'],['-%','1'],['60%','1']];
  const rows=data.map(([score,count],i)=>`<li class="questions-item"><h4><span class="flag"><small>${i+1}</small></span><span class="questions-item-title">架空問題 ${i+1}</span></h4><label class="checkbox"><input class="chkDaimon" type="checkbox" value="q${i+1}"></label><dl><dt>最高得点率</dt><dd style="color:${['blue','red','yellow','black','black','blue'][i]}" id="score-${i}">${score}</dd></dl><dl><dt>合格者平均</dt><dd>80%</dd></dl><dl><dt>演習回数</dt><dd>${count}</dd></dl></li>`).join('');
  await context.route('https://pos.toshin.com/**',async route=>{
    const u=new URL(route.request().url());
    const body=u.pathname.endsWith('PosApplication.aspx')?`<iframe src="${base}EnshuKaishi"></iframe>`:
      u.pathname.endsWith('MondaiKaitoInsatsu')?`<a href="Contents/GetMondaiPdf?daimonId=${u.searchParams.get('DaimonId')}">PDF</a>`:
      `<a href="DaimonBunyabetsuTop?enshuSetId=set">戻る</a><h3>国 大問別演習　国語　現代文</h3><ul>${rows}</ul><button onclick="window.open('MondaiKaitoInsatsu?EnshuSetId=set&DaimonId='+document.querySelector('.chkDaimon:checked').value)">問題・解答用紙 印刷</button>`;
    await route.fulfill({contentType:'text/html; charset=utf-8',body});
  });
  const pos=await context.newPage();await pos.goto('https://pos.toshin.com/SSO1/SSOMenu/PosApplication.aspx');
  const {server,url}=await createGuiServer({context,dir,request});t.after(()=>new Promise(resolve=>server.close(resolve)));
  const gui=await context.newPage();await gui.goto(url);
  await gui.getByRole('radio',{name:'大問別',exact:true}).check();
  await gui.getByRole('radio',{name:'POSで開いている分野の問題',exact:true}).check();
  await gui.getByRole('button',{name:'候補を読み込む'}).click();
  await gui.getByText('6件の候補を読み込みました。').waitFor();
  assert.equal(await gui.locator('#items input:checked').count(),3);
  assert.match(await gui.locator('#items').innerText(),/赤、最高得点率: 80%[\s\S]*黄、最高得点率: 88%[\s\S]*未演習/);
  await gui.locator('#mode').selectOption('percent');
  await gui.locator('#max-score').fill('80');
  assert.equal(await gui.locator('#items .item').count(),3);
  assert.equal(await gui.locator('#items input:checked').count(),3);
  assert.match(await gui.locator('#items').innerText(),/79\.5%[\s\S]*未演習[\s\S]*60%/);
  await gui.locator('#include-unpracticed').uncheck();
  assert.equal(await gui.locator('#items input:checked').count(),2);
  assert.equal(await gui.locator('#start').isEnabled(),true);
  const first=gui.locator('#items input').first();
  await first.focus();
  await gui.waitForTimeout(1700);
  assert.equal(await first.evaluate(el=>document.activeElement===el),true);
  await gui.locator('#max-score').fill('102');
  assert.equal(await gui.locator('#start').isEnabled(),false);
  await gui.locator('#max-score').fill('80');
  assert.equal(await gui.locator('#items input:checked').count(),2);
  await pos.frameLocator('iframe').locator('#score-0').evaluate(e=>e.textContent='85%');
  await gui.getByRole('button',{name:'選択した問題を取得'}).click();
  await gui.getByText('取得が完了しました。').waitFor({timeout:20000});
  assert.deepEqual(requests,['q6']);
  assert.doesNotMatch(await gui.locator('#items').innerText(), /架空問題 1/);
  await gui.getByText(/条件が変わったため対象外: 架空問題 1/).waitFor();
  await gui.setViewportSize({width:390,height:844});
  if(process.env.TOSHIN_TEST_SCREENSHOT)
    await gui.screenshot({path:process.env.TOSHIN_TEST_SCREENSHOT,fullPage:true});
  const layout=await gui.evaluate(()=>({width:innerWidth,content:document.documentElement.scrollWidth,
    outside:[...document.querySelectorAll('main *')].filter(el=>el.getBoundingClientRect().right>innerWidth+1).map(el=>[el.tagName,el.id,el.className,el.getBoundingClientRect().right])}));
  assert.ok(layout.content<=layout.width+1,JSON.stringify(layout));
  assert.ok((await gui.locator('#data-dir').boundingBox()).width>=280,'folder input remains usable on a narrow view');

  await gui.setViewportSize({width:1280,height:900});
  await gui.locator('#finish-recent').click();
  await gui.getByText(/今回取得した1件を選択しました/).waitFor();
  assert.equal(await gui.locator('#saved-files input:checked').count(),1);
  if(process.env.TOSHIN_TEST_SCREENSHOT)await gui.locator('#rename-section').screenshot({path:process.env.TOSHIN_TEST_SCREENSHOT.replace(/\.png$/,'-workflow.png')});
  await gui.locator('#filename-footer').click();
  await gui.getByText(/フッター 1件を追加、失敗 0件/).waitFor();
  assert.equal(await gui.locator('#saved-files input:checked').count(),1);
  await gui.locator('#rename-date').fill('2026-12-17');
  await gui.locator('#rename-start').click();
  await gui.getByText('1件を処理しました。失敗 0件。').waitFor();
  await gui.locator('#load-recent').click();
  await gui.getByText(/今回取得した1件を選択しました/).waitFor();
  assert.equal(await gui.locator('#saved-files input:checked').count(),1);
  assert.match(await gui.locator('#saved-files').innerText(),/20261217-06-架空問題 6\.pdf/);
  assert.equal(await gui.locator('#filename-footer').isDisabled(),true);
});
