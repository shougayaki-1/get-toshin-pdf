import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHighestScoreRate,isReviewTarget} from '../src/score-filter.js';

test('reads the highest rate, not the passing average, with either DOM text order',()=>{
  assert.equal(parseHighestScoreRate('86%\n最高得点率\n80%\n合格者平均'),86);
  assert.equal(parseHighestScoreRate('最高得点率\n76%\n合格者平均\n80%'),76);
  assert.equal(parseHighestScoreRate('34％ 最高得点率 80％ 合格者平均'),34);
  assert.equal(parseHighestScoreRate('60%\n最高得点率\n80%\n合格者平均'),60);
  assert.equal(parseHighestScoreRate('-%\n最高得点率\n80%\n合格者平均'),null);
  assert.equal(parseHighestScoreRate('最高得点率 -% 合格者平均 80%'),null);
  assert.equal(parseHighestScoreRate('合格者平均 80%'),null);
  assert.equal(parseHighestScoreRate('120% 最高得点率'),null);
});

test('only red and yellow (under 80%) are review targets',()=>{
  for(const rate of [0,34,60,70,76,79])assert.equal(isReviewTarget({scoreRate:rate}),true);
  for(const rate of [80,86,100,null,undefined])assert.equal(isReviewTarget({scoreRate:rate}),false);
});

test('keeps decimal rates, full-width digits and explicit unpracticed distinct', async()=>{
  const {parsePracticeCount,matchesQuestionOptions}=await import('../src/score-filter.js');
  assert.equal(parseHighestScoreRate('79.5％ 最高得点率'),79.5);
  assert.equal(parseHighestScoreRate('最高得点率：７９．５％'),79.5);
  assert.equal(parseHighestScoreRate('合格者平均 80% 最高得点率 76%'),76);
  assert.equal(parsePracticeCount('－'),0);
  assert.equal(parsePracticeCount('未演習'),0);
  assert.equal(parsePracticeCount('２回'),2);
  assert.equal(parsePracticeCount(null),null);
  const rules={maxScore:80,includeUnpracticed:true};
  assert.equal(matchesQuestionOptions({scoreRate:79.5,practiceCount:1},rules),true);
  assert.equal(matchesQuestionOptions({scoreRate:80,practiceCount:1},rules),false);
  assert.equal(matchesQuestionOptions({scoreRate:null,practiceCount:1},rules),false);
  assert.equal(matchesQuestionOptions({scoreRate:null,practiceCount:0},rules),true);
  assert.equal(matchesQuestionOptions({scoreRate:null,practiceCount:0},{...rules,includeUnpracticed:false}),false);
  assert.equal(matchesQuestionOptions({scoreRate:0,practiceCount:0},{reviewOnly:true}),false);
});
