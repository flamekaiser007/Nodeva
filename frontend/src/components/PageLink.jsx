import { useContext } from 'react'
import { PageNavigation } from '../pageNavigation'

export default function PageLink({ href, ...props }) {
  const navigate = useContext(PageNavigation)

  function followLink(event) {
    if (!navigate || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        (props.target && props.target !== '_self') || props.download != null) return

    event.preventDefault()
    navigate(href)
  }

  return <a {...props} href={href} onClick={followLink} />
}
