import { useEffect, useState } from 'react';
import { ListProjectSaves } from '../wailsjs/go/app/App';
import type { store } from '../wailsjs/go/models';

function localTime(utc: string) {
  return new Date(utc).toLocaleString('zh-CN', { hour12: false });
}

export default function SavePicker({ current, disabled, open }: {
  current?: store.Summary; disabled: boolean; open: (id: string) => void;
}) {
  const [list, setList] = useState<store.Summary[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    ListProjectSaves().then(items => {
      if (!live) return;
      setList(items);
      setError('');
    }).catch(reason => {
      if (live) setError(String(reason));
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [refresh, current]);

  return <>
    <h2>打开已有存档<button className="button text save-refresh" disabled={loading} onClick={() => setRefresh(n => n + 1)}>刷新</button></h2>
    <select aria-label="打开已有存档" className="save-picker" value="" disabled={disabled || loading || !list.length}
      onChange={event => { if (event.target.value) open(event.target.value); }}>
      <option value="" disabled>{loading ? '正在读取…' : list.length ? '选择分表 · 最近编辑优先' : error ? '读取失败，请刷新' : '暂无存档'}</option>
      {list.map(item => <option key={item.id} value={item.id} disabled={!!item.error}>
        {item.error ? '无法读取 · ' + item.id : (item.id === current?.id ? '当前 · ' : '') +
          (item.player_name || '未命名') + ' · ' + item.song_count + ' 首 · ' + localTime(item.updated_at) +
          ' · 创建于 ' + localTime(item.created_at) + ' · ' + item.id}
      </option>)}
    </select>
    {error && <div className="notice bad" role="alert">{error}</div>}
    {list.some(item => item.error) && <details className="save-errors"><summary>部分存档无法读取</summary>
      {list.filter(item => item.error).map(item => <p key={item.id}>{item.id}.json · {item.error}</p>)}
    </details>}
    <p>导入成功或手动新建时会创建独立存档。存档位于程序同级的 <strong>b50_data</strong> 文件夹，卸载前请备份，卸载会删除存档。</p>
    <div className="rule" />
  </>;
}
