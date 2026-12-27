// 已归档的平台不再注册、展示或调度。仅按稳定 ID 判断，保留原数据库、授权及用户脚本。
export const archivedSources = Object.freeze(["niuniu"]);
export const isArchivedSource = id => archivedSources.includes(id);
