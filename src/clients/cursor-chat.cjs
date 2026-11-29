'use strict';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function agentUrl(id) { return `cursor://anysphere.cursor-deeplink/agent?id=${id}`; }
// Cursor 3.x 已不再即时写入“当前选中的智能体”（旧键 cursor/glass.selectedAgent 已移除，标签状态仅在退出等时机落盘），
// 无法可靠回读确认；系统接受 Cursor 深链接即视为已打开。无效 ID 或未安装 Cursor 时保留提醒。
function createCursorChatOpener({openExternal}={}) {
  return {
    async open(sessionId) {
      if(typeof sessionId!=='string'||!sessionId.startsWith('cursor:')||!UUID.test(sessionId.slice(7)))throw new Error('无法定位这个 Cursor 聊天');
      await openExternal(agentUrl(sessionId.slice(7)));
    },
    receive() { return false; }
  };
}
module.exports={createCursorChatOpener,agentUrl};
