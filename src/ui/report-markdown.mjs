const escapeHtml=text=>text.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const escapedPunctuation=/[\\`*_\[\]<>#]/;

function inline(text,bold=true){
  let html='';
  for(let index=0;index<text.length;){
    if(text[index]==='\\'&&escapedPunctuation.test(text[index+1]||'')){html+=escapeHtml(text[index+1]);index+=2;continue;}
    if(bold&&text.startsWith('**',index)){
      let end=index+2;
      while(end<text.length){
        if(text[end]==='\\'&&escapedPunctuation.test(text[end+1]||'')){end+=2;continue;}
        if(text.startsWith('**',end))break;
        end++;
      }
      if(end<text.length){html+='<strong>'+inline(text.slice(index+2,end),false)+'</strong>';index=end+2;continue;}
    }
    html+=escapeHtml(text[index++]);
  }
  return html;
}

// 仅解析报告使用的 Markdown 结构，其余输入按文本转义，不能直通 HTML。
export function reportMarkdownHtml(markdown){
  const output=[],lists=[];let paragraph=[],quote=[];
  const flushParagraph=()=>{if(paragraph.length){output.push('<p>'+inline(paragraph.join(' '))+'</p>');paragraph=[];}};
  const flushQuote=()=>{if(quote.length){output.push('<blockquote><p>'+inline(quote.join(' '))+'</p></blockquote>');quote=[];}};
  const closeList=()=>output.push('</li></'+lists.pop().tag+'>'),closeLists=()=>{while(lists.length)closeList();};
  for(const line of String(markdown||'').split(/\r?\n/)){
    if(!line.trim()){flushParagraph();flushQuote();closeLists();continue;}
    const quoted=line.match(/^>\s?(.*)$/);
    if(quoted){flushParagraph();closeLists();quote.push(quoted[1]);continue;}
    flushQuote();
    const heading=line.match(/^(#{1,6})\s+(.+)$/),item=line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/);
    if(heading){flushParagraph();closeLists();const level=heading[1].length;output.push('<h'+level+'>'+inline(heading[2])+'</h'+level+'>');}
    else if(item){
      flushParagraph();const indent=item[1].replace(/\t/g,'  ').length,ordered=/\d/.test(item[2]),tag=ordered?'ol':'ul';
      while(lists.length&&indent<lists.at(-1).indent)closeList();
      // 同一层从无序切到有序（或反之）时另起一个列表，编号按 Markdown 起始数字显示。
      if(lists.length&&indent===lists.at(-1).indent&&tag!==lists.at(-1).tag)closeList();
      if(!lists.length||indent>lists.at(-1).indent){const start=ordered?parseInt(item[2],10):1;output.push('<'+tag+(ordered&&start!==1?' start="'+start+'"':'')+'><li>');lists.push({indent,tag});}
      else output.push('</li><li>');
      output.push(inline(item[3]));
    }else{closeLists();paragraph.push(line.trim());}
  }
  flushParagraph();flushQuote();closeLists();return output.join('');
}

// 飞书已有字段标题。每组单独生成有序列表，纯文本也保留从 1 开始的编号。
export function weeklyWorkClipboard(markdown){
  const groups=[];let group,inside=false;
  for(const raw of markdown.split('\n')){
    const line=raw.trim();
    if(!inside){inside=/^##\s+本周工作内容$/.test(line);continue;}
    if(/^#{1,2}\s/.test(line))break;
    if(!line||line.startsWith('>'))continue;
    const heading=line.match(/^#{3,6}\s+(.+)$/);
    if(heading){group={title:heading[1],items:[]};groups.push(group);continue;}
    if(!group){group={title:'',items:[]};groups.push(group);}
    group.items.push(line.replace(/^(?:(?:[-*+]|\d+[.)])\s+|\d+、\s*)/,''));
  }
  const filled=groups.filter(group=>group.items.length);
  if(!filled.length)throw Error('未找到可复制的本周工作内容，请检查源码中的「## 本周工作内容」和工作条目。');
  const text=filled.map(({title,items})=>[title,...items.map((item,i)=>`${i+1}. ${item}`)].filter(Boolean).join('\n')).join('\n\n');
  const html=filled.map(({title,items})=>(title?'<p><strong>'+escapeHtml(title)+'</strong></p>':'')+
    '<ol>'+items.map(item=>'<li>'+escapeHtml(item)+'</li>').join('')+'</ol>').join('<p><br></p>');
  return {text,html};
}
