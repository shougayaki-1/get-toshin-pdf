// The highest score is independent of the pass average in the same row.
export function parseHighestScoreRate(text) {
  const content=String(text ?? '').normalize('NFKC').replace(/[−–—]/g,'-');
  const marker='最高得点率', average='合格者平均';
  const at=content.indexOf(marker);
  if(at<0)return null;
  const left=content.slice(0,at), right=content.slice(at+marker.length);
  const before=left.match(/(?:^|[^\d.,+-])(\d{1,3}(?:\.\d+)?|-)\s*%\s*$/);
  const after=right.match(/^\s*[:：]?\s*(\d{1,3}(?:\.\d+)?|-)\s*%/);
  // When both sides have percentages, skip the value explicitly labeled as the average.
  const beforeIsAverage=before && left.slice(0,before.index+1).trimEnd().endsWith(average);
  if(before && !beforeIsAverage)return validRate(before[1]);
  if(after)return validRate(after[1]);
  return null;
}

function validRate(value) {
  if(value==='-')return null;
  const score=Number(value);
  return Number.isFinite(score) && score>=0 && score<=100 ? score : null;
}

export function parsePracticeCount(text) {
  const normalized=String(text ?? '').normalize('NFKC').trim();
  if(/^(?:[-−–—]|未演習|未受験)$/.test(normalized))return 0;
  const count=normalized.match(/^(\d+)\s*(?:回)?$/);
  if(!count)return null;
  const n=Number(count[1]);
  return Number.isSafeInteger(n) ? n : null;
}

export function isReviewTarget(question) {
  return question.practiceCount!==0 && typeof question.scoreRate==='number' &&
    Number.isFinite(question.scoreRate) && question.scoreRate>=0 && question.scoreRate<80;
}

export function matchesQuestionOptions(question, {colors=null,maxScore=null,includeUnpracticed=true,reviewOnly=false,onlyUnpracticed=false,requirePracticed=false}={}) {
  if(reviewOnly && !isReviewTarget(question))return false;
  if(onlyUnpracticed)return question.practiceCount===0;
  if(requirePracticed && !Number.isSafeInteger(question.practiceCount))return false;
  if(question.practiceCount===0)return includeUnpracticed;
  if(colors!==null)return colors.includes(question.scoreColor);
  if(maxScore===null)return true;
  return typeof question.scoreRate==='number' && Number.isFinite(question.scoreRate) &&
    question.scoreRate>=0 && question.scoreRate<=100 && question.scoreRate<maxScore;
}
