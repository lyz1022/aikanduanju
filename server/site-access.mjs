// 站点口令仍由部署环境提供。数据库仅记录是否要求验证，未做选择时默认开启。
export function createSiteAccess(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS site_access (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    token_required INTEGER NOT NULL CHECK(token_required IN (0,1))
  )`);
  const save = db.prepare(`INSERT INTO site_access (id,token_required) VALUES (1,?)
    ON CONFLICT(id) DO UPDATE SET token_required=excluded.token_required`);
  let enabled = db.prepare('SELECT token_required FROM site_access WHERE id=1').get()?.token_required !== 0;
  return {
    get enabled() { return enabled; },
    setEnabled(value) {
      if (typeof value !== 'boolean') throw new TypeError('需要布尔值');
      save.run(value ? 1 : 0);
      enabled = value;
    },
  };
}
