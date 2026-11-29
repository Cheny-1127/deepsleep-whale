// 阅读预览与 Markdown 源码共用一个切换按钮；按钮文字始终是点击后会进入的视图。
export function createViewToggle({button,preview,source,onPreview}){
  let mode='preview';
  function show(next){
    mode=next==='source'?'source':'preview';
    if(mode==='preview')onPreview?.();
    preview.hidden=mode!=='preview';source.hidden=mode!=='source';
    button.dataset.mode=mode;button.textContent=mode==='preview'?'查看源码':'阅读预览';
  }
  button.addEventListener('click',()=>show(mode==='preview'?'source':'preview'));
  return {show,get mode(){return mode;}};
}

export const viewToggleHtml=id=>`<button id="${id}" class="outline report-view-toggle" type="button" data-mode="preview">查看源码</button>`;
