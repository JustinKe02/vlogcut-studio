/** Keep the take number in view when a long camera filename is clipped. */
export function MediaName({name, className = ''}: {name: string; className?: string}) {
  const tail = name.match(/\d{3,6}(?:[_-][a-z])?\.[a-z\d]{2,5}$/i)?.[0]
  const split = tail && name.length > tail.length + 4 ? name.length - tail.length : 0
  return <span className={'vc-media-name ' + className} title={name}>
    <span>{split ? name.slice(0, split) : name}</span>
    {split > 0 && <span>{tail}</span>}
  </span>
}
