'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {dailyContent}=require('../src/reports/model.cjs');
const render=async content=>(await import('../src/ui/report-markdown.mjs')).reportMarkdownHtml(content);
const entry=(id,title,status='done',details='')=>({id,sourceKey:id,date:'2026-10-28',title,details,source:'manual',status,included:true,sourceActive:true});

test('daily Markdown renders business headings, bold work titles and nested result lists',async()=>{
  const content=dailyContent([entry('done','完成支付校验','done','验证正常支付\n补齐超时处理'),entry('risk','等待接口确认','blocked'),entry('plan','回归退款流程','planned')],'2026-10-28');
  const html=await render(content);
  assert.match(html,/<h1>工作日报 · 2026-10-28<\/h1><p>今日工作 1 项<\/p>/);
  assert.match(html,/<h2>今日工作<\/h2><ul><li><strong>完成支付校验<\/strong>（已完成）<ul><li>验证正常支付<\/li><li>补齐超时处理<\/li><\/ul><\/li><\/ul>/);
  assert.match(html,/<h2>问题与风险<\/h2>/);assert.match(html,/<h2>工作计划<\/h2>/);
});

test('escaped user punctuation stays literal and source HTML cannot create active elements',async()=>{
  const title='保留 *星号*、[括号]、_下划线_、`代码` 与 \\ 路径';
  const content=dailyContent([entry('literal',title,'done','<img src=x onerror=alert(1)>\n<script>alert(1)</script> & "引号"')],'2026-10-28');
  const html=await render(content);
  assert.ok(html.includes('<strong>'+title+'</strong>'));
  assert.match(html,/&lt;img src=x onerror=alert\(1\)&gt;/);assert.match(html,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html,/&amp; &quot;引号&quot;/);assert.doesNotMatch(html,/<(?:img|script|a|iframe)\b/);
  assert.equal(await render('<svg onload=alert(1)>'),'<p>&lt;svg onload=alert(1)&gt;</p>');
});

test('empty reports and adjacent sibling works retain their readable structure',async()=>{
  assert.equal(await render(dailyContent([],'2026-10-28')),'<h1>工作日报 · 2026-10-28</h1><p>今日工作 0 项</p><p>暂无工作记录。</p>');
  assert.equal(await render('- **第一项**\n  - 结果\n- **第二项**\n\n结束说明'),'<ul><li><strong>第一项</strong><ul><li>结果</li></ul></li><li><strong>第二项</strong></li></ul><p>结束说明</p>');
});

test('weekly suggestion quotes render clearly while escaping embedded HTML',async()=>{
  assert.equal(await render('## 本周工作思考\n\n> 建议稿，待确认。\n> <img src=x onerror=alert(1)>\n\n- 补齐超时边界。'),'<h2>本周工作思考</h2><blockquote><p>建议稿，待确认。 &lt;img src=x onerror=alert(1)&gt;</p></blockquote><ul><li>补齐超时边界。</li></ul>');
});

test('numbered lines render as ordered lists and stay separate from bullet lists',async()=>{
  assert.equal(await render('### 功能交付\n\n1. 新增 <接口>\n2. 修复 **超时**'),'<h3>功能交付</h3><ol><li>新增 &lt;接口&gt;</li><li>修复 <strong>超时</strong></li></ol>');
  assert.equal(await render('3) 第三项\n4) 第四项'),'<ol start="3"><li>第三项</li><li>第四项</li></ol>');
  assert.equal(await render('- 无序\n1. 有序'),'<ul><li>无序</li></ul><ol><li>有序</li></ol>');
});

test('weekly work copies only the field body with independent rich and plain numbering',async()=>{
  const {weeklyWorkClipboard}=await import('../src/ui/report-markdown.mjs');
  const result=weeklyWorkClipboard('# 周报\r\n## 本周工作内容\r\n### 功能交付\n1. 新增 A & B\n\n2. 新增页面\n### 迭代完善\n- 修复 <img>\n## 本周工作思考\n1. 不复制\n## 下周工作计划\n1. 不复制');
  assert.equal(result.text,'功能交付\n1. 新增 A & B\n2. 新增页面\n\n迭代完善\n1. 修复 <img>');
  assert.equal(result.html,'<p><strong>功能交付</strong></p><ol><li>新增 A &amp; B</li><li>新增页面</li></ol><p><br></p><p><strong>迭代完善</strong></p><ol><li>修复 &lt;img&gt;</li></ol>');
  for(const empty of ['## 下周工作计划\n1. 计划','## 本周工作内容\n### 功能交付\n## 来源记录\n1. 日报'])assert.throws(()=>weeklyWorkClipboard(empty),/未找到/);
});
