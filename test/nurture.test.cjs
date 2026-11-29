const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
test('feeding is bounded and growth persists after reload', () => {
  const dir = fs.mkdtempSync('/tmp/whale-care-');
  const file = require.resolve('../vendor/nurture.cjs');
  try {
    let nurture = require(file);
    nurture.setSaveDir(dir);
    for (let i = 0; i < 6; i++) nurture.feed();
    assert.equal(nurture.snapshot().satiety, 100);
    nurture.pat(); nurture.workCompleted();
    delete require.cache[file]; nurture = require(file); nurture.setSaveDir(dir);
    assert.equal(nurture.snapshot().totalWorkSessions, 1);
    assert.equal(nurture.snapshot().totalPats, 1);
    nurture.tick(1000);
    assert.equal(nurture.snapshot().satiety, 0);
  } finally { delete require.cache[file]; fs.rmSync(dir, { recursive: true }); }
});

test('an interrupted save keeps the last complete stats and a corrupt file is preserved, not overwritten', () => {
  const path = require('node:path');
  const dir = fs.mkdtempSync('/tmp/whale-care-');
  const file = require.resolve('../vendor/nurture.cjs');
  const fresh = () => { delete require.cache[file]; const value = require(file); value.setSaveDir(dir); return value; };
  try {
    let nurture = fresh();
    nurture.workCompleted(); nurture.workCompleted();
    // 模拟写入临时文件后进程中断：留下半截临时文件，原文件仍是上一次的完整内容。
    fs.writeFileSync(path.join(dir, 'save.json.tmp'), '{"growth": 9');
    nurture = fresh();
    assert.equal(nurture.snapshot().growth, 2, '半截临时文件不影响已保存的数值');
    nurture.pat();
    assert.ok(!fs.existsSync(path.join(dir, 'save.json.tmp')), '下次保存会整体替换临时文件');
    // 原文件损坏（例如旧版本直接覆盖写入时被打断）时改名保留，不被默认值覆盖。
    const broken = '{"satiety": 40, "growth": 58';
    fs.writeFileSync(path.join(dir, 'save.json'), broken);
    nurture = fresh();
    assert.equal(nurture.snapshot().growth, 0);
    const kept = fs.readdirSync(dir).filter(name => name.startsWith('save.json.broken-'));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), broken, '损坏的原文件原样保留，便于手动恢复');
  } finally { delete require.cache[file]; fs.rmSync(dir, { recursive: true }); }
});
