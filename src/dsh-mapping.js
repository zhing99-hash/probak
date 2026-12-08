import path from 'node:path';
import { isInside, validateRelative } from './policy.js';

/** Only structural working directories move. Text, tool arguments and every other event value stay intact. */
export function mapDshSession(header, events, source, target) {
  if (!path.isAbsolute(source || '') || !path.isAbsolute(target || '')) throw new Error('项目路径与当前操作系统不兼容');
  const allowedHeader = ['version','id','createdAt','cwd','isSeeded','delegationDepth'];
  if (!header || Object.keys(header).some(key => !allowedHeader.includes(key)) || header.version !== 4 ||
      header.isSeeded !== false || header.delegationDepth !== 0) throw new Error('仅支持无额外头部字段的独立 v4 会话');
  const mappings = new Map(); let mappedFields = 0;
  function mapped(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || !isInside(path.resolve(source), path.resolve(value))) throw new Error('工作目录引用源项目范围外或不是绝对路径；不能自动映射');
    const relative = path.relative(path.resolve(source), path.resolve(value));
    if (relative) validateRelative(relative.split(path.sep).join('/'));
    const destination = path.join(target, relative);
    const record = mappings.get(value) || { source: value, target: destination, occurrences: 0 };
    record.occurrences++; mappings.set(value, record); mappedFields++;
    if (mappings.size > 1000) throw new Error('结构化工作目录数量超过准备上限');
    return destination;
  }
  const resultHeader = { ...header, cwd: mapped(header.cwd) }, resultEvents = structuredClone(events);
  const envelope = ['type','seq','time','data','surfaceOp','sourceEventSeqs','ignorable'];
  for (const event of resultEvents) {
    if (Object.keys(event).some(key => !envelope.includes(key))) throw new Error('未知事件外层字段不能自动准备');
    if (event.type === 'working-directory/change') {
      if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data) || Object.keys(event.data).length !== 1 || !Object.hasOwn(event.data,'cwd')) throw new Error('工作目录变更记录含有未知字段');
      event.data.cwd = mapped(event.data.cwd);
    }
  }
  return { header: resultHeader, events: resultEvents, mappedFields, mappings: [...mappings.values()] };
}
