// lib/store.mjs —— 消息短引用工具（FS 后端删除后此模块仅余 shortRef 一个活用导出）。

// 消息短引用：取 ULID 末 6 位作为人类可引用的编号（线程化用）。短 id 原样；空→''。
export function shortRef(id) {
  return typeof id === 'string' && id.length > 6 ? id.slice(-6) : (id ?? '')
}
