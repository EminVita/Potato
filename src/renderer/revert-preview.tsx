import type { RevertPreview as Preview } from '../shared/protocol'

export function RevertPreview({ files }: { files: Preview }) {
  return <div className="revert-preview">
    <p>以下差异将写入工作区。命令运行期间的改动可能包含你的手动编辑。</p>
    {files.map(file => <details open key={file.path}><summary>{file.path}</summary><pre>{file.diff}</pre></details>)}
  </div>
}
