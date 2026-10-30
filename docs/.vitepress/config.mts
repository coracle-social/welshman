import {defineConfig, type DefaultTheme} from "vitepress"
import typeDocSidebar from "../reference/typedoc-sidebar.json"

// VitePress renders the whole sidebar tree into every page's static HTML, so pointing all
// of /reference/ at the full typedoc tree makes each page carry every other package's
// entries. Scope each package to its own path instead; the /reference/ landing page keeps
// the full tree since it's the index.
const referenceSidebar: DefaultTheme.SidebarMulti = Object.fromEntries(
  (typeDocSidebar as DefaultTheme.SidebarItem[])
    .filter(pkg => pkg.link)
    .map(pkg => [pkg.link!, [{...pkg, collapsed: false}]]),
)

export default defineConfig({
  title: "Welshman",
  description: "The official Welshman documentation",
  ignoreDeadLinks: true,
  themeConfig: {
    nav: [
      {text: "Guide", link: "/what-is-welshman"},
      {text: "Reference", link: "/reference/"},
    ],
    sidebar: {
      ...referenceSidebar,
      "/reference/": [...typeDocSidebar],
      "/": [
        {
          text: "Introduction",
          items: [
            {text: "What is Welshman", link: "/what-is-welshman"},
            {text: "Getting started", link: "/getting-started"},
          ],
        },
        {
          text: "@welshman/app",
          link: "/app/",
          items: [
            {text: "The App", link: "/app/app"},
            {text: "User & Sessions", link: "/app/user"},
            {text: "Plugin Architecture", link: "/app/plugins"},
            {text: "Data Plugins", link: "/app/data"},
            {text: "Publishing Events", link: "/app/publishing"},
            {text: "Making Requests", link: "/app/requests"},
            {text: "Routing & Tags", link: "/app/routing"},
            {text: "Web of Trust", link: "/app/wot"},
            {text: "Feeds & Search", link: "/app/feeds-and-search"},
          ],
        },
        {
          text: "@welshman/domain",
          link: "/domain/",
          items: [
            {text: "Readers & Writers", link: "/domain/readers-and-writers"},
            {text: "Profile", link: "/domain/profile"},
            {text: "Lists", link: "/domain/lists"},
            {text: "Rooms", link: "/domain/rooms"},
            {text: "Relay Membership", link: "/domain/relay-membership"},
            {text: "Handlers", link: "/domain/handlers"},
            {text: "Zaps", link: "/domain/zaps"},
            {text: "Content", link: "/domain/content"},
            {text: "Wiki", link: "/domain/wiki"},
            {text: "Badges", link: "/domain/badges"},
          ],
        },
        {
          text: "@welshman/util",
          link: "/util/",
          items: [
            {text: "Kinds", link: "/util/kinds"},
            {text: "Address", link: "/util/address"},
            {text: "Event References", link: "/util/event-ref"},
            {text: "Links", link: "/util/links"},
            {text: "Events", link: "/util/events"},
            {text: "Filters", link: "/util/filters"},
            {text: "Tags", link: "/util/tags"},
            {text: "Relays", link: "/util/relay"},
            {text: "Lightning", link: "/util/lightning"},
            {text: "Relay Auth", link: "/util/nip42"},
            {text: "HTTP Auth", link: "/util/nip98"},
            {text: "Blossom", link: "/util/blossom"},
            {text: "Relay Management", link: "/util/nip86"},
          ],
        },
        {
          text: "@welshman/net",
          link: "/net/",
          items: [
            {text: "Context", link: "/net/context"},
            {text: "Messages", link: "/net/message"},
            {text: "Adapters", link: "/net/adapter"},
            {text: "Sockets", link: "/net/socket"},
            {text: "Pool", link: "/net/pool"},
            {text: "NIP 42 Auth", link: "/net/auth"},
            {text: "Socket Policy", link: "/net/policy"},
            {text: "Making Requests", link: "/net/request"},
            {text: "Publishing Events", link: "/net/publish"},
            {text: "Counting Events", link: "/net/count"},
            {text: "Negentropy", link: "/net/diff"},
            {text: "Wrap Manager", link: "/net/wrap-manager"},
          ],
        },
        {
          text: "@welshman/signer",
          link: "/signer/",
          items: [
            {text: "ISigner", link: "/signer/isigner"},
            {text: "NIP 01", link: "/signer/nip-01"},
            {text: "NIP 07", link: "/signer/nip-07"},
            {text: "NIP 46", link: "/signer/nip-46"},
            {text: "NIP 55", link: "/signer/nip-55"},
            {text: "NIP 59", link: "/signer/nip-59"},
          ],
        },
                {
          text: "@welshman/content",
          link: "/content/",
          items: [
            {text: "Parser", link: "/content/parser"},
            {text: "Renderer", link: "/content/render"},
          ],
        },
        {
          text: "@welshman/editor",
          link: "/editor/",
          items: [],
        },
        {
          text: "@welshman/feeds",
          link: "/feeds/",
          items: [
            {text: "Core", link: "/feeds/core"},
            {text: "Utilities", link: "/feeds/utils"},
            {text: "Compiler", link: "/feeds/compiler"},
            {text: "Controller", link: "/feeds/controller"},
          ],
        },
        {
          text: "@welshman/store",
          link: "/store/",
          items: [
            {text: "Throttled", link: "/store/throttle"},
            {text: "Synced", link: "/store/synced"},
            {text: "Getter", link: "/store/getter"},
            {text: "Projection", link: "/store/projection"},
            {text: "Repository", link: "/store/repository"},
            {text: "Tracker", link: "/store/tracker"},
            {text: "Derivations", link: "/store/derivations"},
          ],
        },
        {
          text: "@welshman/lib",
          link: "/lib/",
          items: [
            {text: "Utilities", link: "/lib/tools"},
            {text: "LRU cache", link: "/lib/lru"},
            {text: "Task Queue", link: "/lib/task-queue"},
            {text: "Normalize URL", link: "/lib/normalize-url"},
            {text: "Deferred", link: "/lib/deferred"},
            {text: "Emitter", link: "/lib/emitter"},
          ],
        },
      ],
    },
    socialLinks: [{icon: "github", link: "https://github.com/vuejs/vitepress"}],
  },
})
