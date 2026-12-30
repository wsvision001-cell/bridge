'use strict';
// 离屏页面里的弹出层（下拉框、日期、输入建议）。
//
// 它们是独立的系统弹窗：画面单独出一张小纹理，不在整页那张里。下拉框改成页内绘制才看得见；其余的只能把那张小纹理
// 挡下来——画布只有一张，把它当整页画上去会冲掉画面。

// 点下去那一刻把下拉框切成 Chromium 的页内可定制下拉（appearance: base-select），选项列表就画在页面里、跟着画面走；失焦还原外观。
const SELECT_CSS = 'select[data-bridge-picker],select[data-bridge-picker]::picker(select){appearance:base-select}';

// 标记记在 document 上而不是 window 上：iframe 从初始空白页换到同源页面时 window 会被沿用，文档与监听却是新的。
const selectScript = (adoptSheet) => `(() => {
  if (document.__bridgeSelectPicker) return; document.__bridgeSelectPicker = 1;
  const adopt = ${adoptSheet};
  adopt();
  document.addEventListener('mousedown', (e) => {
    const s = e.target && e.target.closest ? e.target.closest('select') : null;
    if (!s || s.multiple || s.size > 1 || s.hasAttribute('data-bridge-picker')) return;
    adopt();
    s.setAttribute('data-bridge-picker', '');
    s.addEventListener('blur', () => s.removeAttribute('data-bridge-picker'), { once: true });
  }, true);
})()`;

const MAIN_JS = selectScript('() => {}');
// insertCSS 只管主帧，子帧的样式由脚本自己加；页面整个换掉 adoptedStyleSheets 时会把它冲掉，所以点下去时再补一次。
const FRAME_JS = selectScript(`((sheet) => {
    sheet.replaceSync(${JSON.stringify(SELECT_CSS)});
    return () => { if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; };
  })(new CSSStyleSheet())`);

function wireSelectPicker(contents) {
  contents.on('dom-ready', () => {
    contents.insertCSS(SELECT_CSS).catch(() => {});
    contents.executeJavaScript(MAIN_JS, true).catch(() => {});
  });
  // 帧换地址（含换进程）时还是同一个 WebFrameMain，监听一次就够
  contents.on('frame-created', (_event, { frame }) => {
    if (!frame?.parent) return;
    // 不带用户手势：否则每个嵌入框一加载就白得一次「用户点过」，可以自己弹窗、自动出声
    frame.on('dom-ready', () => { frame.executeJavaScript(FRAME_JS).catch(() => {}); });
  });
}

const isPopupTexture = (texture) => texture?.textureInfo?.widgetType === 'popup';

module.exports = { wireSelectPicker, isPopupTexture };
