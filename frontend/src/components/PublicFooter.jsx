import Brand from './Brand'

export default function PublicFooter({ onOpenHelp, accountAction } = {}) {
  return (
    <footer className="border-t border-[#dce6de] bg-[#eaf0e9]">
      <div className="mx-auto flex max-w-7xl flex-wrap items-start justify-between gap-6 px-4 py-8 sm:px-8">
        <div>
          <Brand />
          <p className="mt-2 text-sm text-[#466056]">A marketplace for rentable CPU and GPU compute.</p>
        </div>
        <nav aria-label="Footer" className="flex flex-wrap gap-x-6 gap-y-3 pt-2 text-sm font-medium">
          <a href="/discover">Discover</a>
          <a href="/about">About</a>
          {onOpenHelp
            ? <button type="button" aria-haspopup="dialog" onClick={() => onOpenHelp('how-it-works')} className="text-left hover:underline">How it works</button>
            : <a href="/how-it-works">How it works</a>}
          <a href="/discover?view=share">For providers</a>
          {onOpenHelp
            ? <button type="button" aria-haspopup="dialog" onClick={() => onOpenHelp('faq')} className="text-left hover:underline">FAQ</button>
            : <a href="/faq">FAQ</a>}
          {accountAction ?? <a href="/sign-in">Sign in</a>}
        </nav>
      </div>
    </footer>
  )
}
