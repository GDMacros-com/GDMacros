"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ComponentType, type SVGProps } from "react";
import { LANGUAGES, site } from "@/lib/site";
import { currentTranslateLang, setTranslateLang } from "./GoogleTranslate";
import AccountLink from "./AccountLink";
import AdminLink from "./AdminLink";
import ThemeToggle from "./ThemeToggle";
import {
  ChevronDownIcon,
  CompassIcon,
  GithubIcon,
  GlobeIcon,
  LanguagesIcon,
  ListIcon,
  MenuIcon,
  UserPlusIcon,
  XIcon,
} from "./icons";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

interface MenuItem {
  label: string;
  href: string;
  desc?: string;
  external?: boolean;
}

const MORE_ITEMS: MenuItem[] = [
  { label: "How to install", href: "/install", desc: "Loading a macro into the game" },
  { label: "Favorites", href: "/favorites", desc: "Macros you saved in this browser" },
  { label: "FAQ", href: "/faq", desc: "Macro formats, compatibility and playback" },
  { label: "Guidelines", href: "/guidelines", desc: "What gets accepted, and how" },
  { label: "Submit a macro", href: "/submit", desc: "Send a Geometry Dash 2.2091 macro" },
  { label: "Your submissions", href: "/submissions", desc: "Status of what you sent in" },
  { label: "Support tickets", href: "/support", desc: "Private conversations with the admins" },
  { label: "Send a suggestion", href: "/support/new", desc: "Tell us what would improve GDMacros" },
  { label: "About", href: "/about", desc: "What this site is" },
  { label: "API documentation", href: "/docs/api", desc: "Build with the public macro catalog" },
  { label: "Privacy", href: "/privacy", desc: "Analytics, cookies and third parties" },
];

/* -------------------------------------------------------------------------- */

function useDismiss(onDismiss: () => void, active: boolean) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;

    function onPointerDown(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onDismiss();
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onDismiss();
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [active, onDismiss]);

  return ref;
}

function MenuLink({ item, onNavigate }: { item: MenuItem; onNavigate: () => void }) {
  const content = (
    <span className="min-w-0">
      <span className="block text-[13.5px] font-medium text-text">{item.label}</span>
      {item.desc && <span className="mt-0.5 block text-[12px] leading-snug text-muted">{item.desc}</span>}
    </span>
  );

  const className = "flex items-start gap-2.5 rounded-lg px-3 py-2 transition-colors hover:bg-surface-2";

  return item.external ? (
    <a href={item.href} target="_blank" rel="noopener noreferrer" className={className} onClick={onNavigate}>
      {content}
    </a>
  ) : (
    <Link href={item.href} prefetch={item.href === "/docs/api" ? false : undefined} className={className} onClick={onNavigate}>
      {content}
    </Link>
  );
}

function NavMenu({ label, icon: NavIcon, items }: { label: string; icon: Icon; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(() => setOpen(false), open);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium transition-colors ${
          open ? "bg-surface-2 text-text" : "text-text-dim hover:bg-surface-2 hover:text-text"
        }`}
      >
        <NavIcon className="h-4 w-4" />
        {label}
        <ChevronDownIcon
          className={`h-3.5 w-3.5 text-muted transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div
          role="menu"
          className="animate-menu-in absolute top-[calc(100%+6px)] left-0 z-50 w-64 rounded-xl border border-border bg-nav p-1.5 shadow-2xl"
        >
          {items.map((item) => (
            <MenuLink key={item.label} item={item} onNavigate={() => setOpen(false)} />
          ))}
        </div>
      )}
    </div>
  );
}

function LanguageMenu() {
  const [open, setOpen] = useState(false);
  const [lang, setLang] = useState("en");
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const ref = useDismiss(() => setOpen(false), open);

  // Google's own cookie is the source of truth, so a reload keeps the choice.
  useEffect(() => {
    setLang(currentTranslateLang());
  }, []);

  // Reset the filter each time it opens, and put the caret in the box, since
  // scanning 100+ languages by eye is slower than typing three letters.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    const id = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  function pick(code: string) {
    setLang(code);
    setOpen(false);
    setTranslateLang(code);
  }

  const active = LANGUAGES.find((l) => l.code === lang) ?? LANGUAGES[0];

  // Matches the native name, the English name or the code, so "de", "German"
  // and "Deutsch" all find the same entry.
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return LANGUAGES;
    return LANGUAGES.filter(
      (l) =>
        l.label.toLowerCase().includes(needle) ||
        l.english.toLowerCase().includes(needle) ||
        l.code.toLowerCase().includes(needle),
    );
  }, [query]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`Language: ${active.label}`}
        className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium transition-colors ${
          open ? "bg-surface-2 text-text" : "text-text-dim hover:bg-surface-2 hover:text-text"
        }`}
      >
        <LanguagesIcon className="h-4 w-4" />
        <ChevronDownIcon
          className={`h-3.5 w-3.5 text-muted transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div
          role="menu"
          className="animate-menu-in absolute top-[calc(100%+6px)] left-0 z-50 flex max-h-[70vh] w-[280px] flex-col rounded-xl border border-border bg-nav shadow-2xl"
        >
          <div className="border-b border-border-soft p-1.5">
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${LANGUAGES.length} languages...`}
              aria-label="Search languages"
              className="h-9 w-full rounded-lg border border-border bg-surface px-3 text-[13px] text-text outline-none placeholder:text-muted focus:border-accent"
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {shown.length === 0 ? (
              <p className="px-3 py-6 text-center text-[12.5px] text-muted">
                No language matches &ldquo;{query}&rdquo;.
              </p>
            ) : (
              shown.map((l) => (
                <button
                  key={l.code}
                  type="button"
                  onClick={() => pick(l.code)}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-2 ${
                    l.code === lang ? "bg-surface-2" : ""
                  }`}
                >
                  <span className="min-w-0">
                    <span
                      className={`block truncate text-[13.5px] ${
                        l.code === lang ? "font-semibold text-accent-soft" : "text-text-dim"
                      }`}
                    >
                      {l.label}
                    </span>
                    {/* The English name is what most people will recognise when
                        the native script is unfamiliar. */}
                    {l.english !== l.label && (
                      <span className="mt-0.5 block truncate text-[11.5px] text-muted">
                        {l.english}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-muted uppercase">
                    {l.code}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */

export default function Navbar() {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <header className="animate-fade-in sticky top-0 z-40 border-b border-border-soft bg-nav/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-[1320px] items-center gap-1 px-4 sm:px-6">
        <Link href="/" className="group mr-3 flex shrink-0 items-center gap-2.5 transition-transform duration-200 active:scale-95" onClick={() => setMobileOpen(false)}>
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-accent text-white shadow-lg shadow-accent/25 transition-transform duration-300 ease-out group-hover:rotate-[18deg]">
            <GlobeIcon className="h-[18px] w-[18px]" />
          </span>
          <span className="hidden text-[15px] font-extrabold tracking-[0.06em] text-text uppercase sm:inline">{site.name}</span>
        </Link>

        <Link
          href="/download-mod"
          onClick={() => setMobileOpen(false)}
          className="hidden shrink-0 rounded-lg px-2.5 py-2 text-[13.5px] font-bold text-accent-soft transition-colors hover:bg-surface-2 sm:block"
        >
          Download Mod
        </Link>

        <nav className="hidden items-center gap-0.5 lg:flex">
          <Link
            href="/"
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium text-text-dim transition-colors hover:bg-surface-2 hover:text-text"
          >
            <ListIcon className="h-4 w-4" />
            Macros
          </Link>
          <Link href="/legacy" className="rounded-lg px-2.5 py-2 text-[13.5px] font-medium text-text-dim hover:bg-surface-2 hover:text-text">
            2.2081
          </Link>
          <NavMenu label="More" icon={CompassIcon} items={MORE_ITEMS} />
          <LanguageMenu />
        </nav>

        <div className="ml-auto flex items-center gap-0.5">
          <AdminLink />

          {/* The main call to action. A label rather than an icon, because an
              icon does not tell a first-time visitor that they can send their
              own macro in. */}
          <Link
            href="/submit"
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12.5px] font-bold tracking-wide text-white uppercase shadow-lg shadow-accent/20 transition-[background-color,transform] duration-200 ease-out hover:bg-accent-hover active:scale-95 active:duration-75 sm:px-3.5"
          >
            <UserPlusIcon className="h-[15px] w-[15px]" />
            {/* "Submit" always shows, so the button is never a bare icon.
                "Macro" is added once there is room for it. */}
            <span>Submit</span>
            <span className="hidden sm:inline">&nbsp;Macro</span>
          </Link>

          <ThemeToggle />
          <AccountLink />
          <a
            href={site.repo}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub repository"
            title="GitHub"
            className="hidden h-9 w-9 place-items-center rounded-lg text-muted transition-[color,background-color,transform] duration-200 hover:bg-surface-2 hover:text-text active:scale-90 active:duration-75 sm:grid"
          >
            <GithubIcon className="h-[17px] w-[17px]" />
          </a>

          <button
            type="button"
            onClick={() => setMobileOpen((v) => !v)}
            aria-label="Toggle navigation"
            aria-expanded={mobileOpen}
            className="ml-0.5 grid h-9 w-9 place-items-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-text lg:hidden"
          >
            {mobileOpen ? <XIcon className="h-[18px] w-[18px]" /> : <MenuIcon className="h-[18px] w-[18px]" />}
          </button>
        </div>
      </div>

      {/* Reading progress, driven entirely by a scroll timeline. No listeners. */}
      <span
        aria-hidden="true"
        className="scroll-progress absolute inset-x-0 bottom-0 h-[2px] bg-gradient-to-r from-accent to-accent-soft"
      />

      {mobileOpen && (
        <div className="border-t border-border-soft bg-nav px-4 py-3 lg:hidden">
          <div className="mb-2 flex flex-col gap-2">
            <Link
              href="/submit"
              onClick={() => setMobileOpen(false)}
              className="block rounded-lg bg-accent px-3 py-2.5 text-center text-[13px] font-bold tracking-wide text-white uppercase transition-[background-color,transform] duration-200 ease-out hover:bg-accent-hover active:scale-95"
            >
              Submit Macro
            </Link>
            <AdminLink mobile />
          </div>
          <Link
            href="/download-mod"
            onClick={() => setMobileOpen(false)}
            className="block rounded-lg px-3 py-2 text-[13.5px] font-bold text-accent-soft hover:bg-surface-2 sm:hidden"
          >
            Download Mod
          </Link>
          <MenuLink item={{ label: "All macros", href: "/" }} onNavigate={() => setMobileOpen(false)} />
          <MenuLink item={{ label: "2.2081", href: "/legacy" }} onNavigate={() => setMobileOpen(false)} />
          {MORE_ITEMS.map((item) => (
            <MenuLink key={item.label} item={item} onNavigate={() => setMobileOpen(false)} />
          ))}
          <MenuLink
            item={{ label: "GitHub repository", href: site.repo, external: true }}
            onNavigate={() => setMobileOpen(false)}
          />
        </div>
      )}
    </header>
  );
}
