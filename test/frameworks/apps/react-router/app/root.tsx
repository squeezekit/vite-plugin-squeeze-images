import { Links, Meta, Outlet, Scripts } from 'react-router'
import logo from './logo.svg'

export const links = () => [
  { rel: 'icon', href: logo },
  { rel: 'manifest', href: '/site.webmanifest' },
]

export default function App() {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <Meta />
        <Links />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  )
}
