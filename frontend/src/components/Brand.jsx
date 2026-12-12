import PageLink from './PageLink'
export function BrandLogo() {
  return <img src="/nodeva-logo.png" width="560" height="100" alt="" className="h-auto w-32 sm:w-40" />
}

export default function Brand() {
  return (
    <PageLink href="/" aria-label="NODEVA home" className="inline-flex items-center py-1">
      <BrandLogo />
    </PageLink>
  )
}
