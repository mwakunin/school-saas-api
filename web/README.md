# The office's screens

A Next.js app for a school's bursar and head: what each class owes, one pupil's
account, the M-Pesa payments nobody has claimed, fee reminders, and loading the
register from a spreadsheet. It has no database and no secrets. Everything it
shows and does goes through the API in the folder above, with the same session
cookie.

## Running it

The API and this app run side by side:

```sh
# in the folder above
pnpm dev                  # the API, on http://localhost:9999
pnpm seed:demo            # once, for a school with something in it

# here
pnpm install
pnpm dev                  # http://demo.localhost:3000
```

Open it at a school's address, such as `http://demo.localhost:3000`. There is
no school at `http://localhost:3000`, so it has nothing to show there.

The API must have `BETTER_AUTH_URL=http://localhost:3000`, or it refuses to
sign anybody in from this address. That setting is the address people open, not
the one the API listens on. If the API runs on another port, set `API_URL` in
`.env` here.

## Checking it

```sh
pnpm lint && pnpm typecheck && pnpm test
pnpm screens              # opens every screen in Chromium at two sizes
```

`pnpm screens` needs both servers and the demo school. It saves pictures in
`screenshots/` and fails on anything axe finds, on a page wider than the phone,
and on text nobody could see. It sends nothing.

After a change to the API's routes, run `pnpm openapi` in the folder above and
`pnpm codegen` here, and commit `src/lib/api/schema.d.ts`. CI fails if it is
out of date.

## Deploying it

```sh
docker build -t school-web web
```

One image serves every school and every domain, because the app always calls the
address it was opened at. So one proxy has to send that address to both
servers, and pass on the `Host` header, which is how the API knows the school:

| Address | Goes to |
| --- | --- |
| `/api/auth/*` | the API, as it is |
| `/api/*` | the API, without the `/api` |
| `/verify/*` | the API, as it is. The QR codes on printed documents open this |
| `/webhooks/*` | the API, as it is, if Safaricom calls this domain |
| anything else | this app |

With Caddy, that is:

```caddy
example.co.ke, *.example.co.ke {
	tls {
		dns <provider> <credentials>    # a wildcard certificate needs this
	}

	handle /api/auth/* {
		reverse_proxy api:9999
	}
	handle_path /api/* {
		reverse_proxy api:9999
	}
	handle /verify/* {
		reverse_proxy api:9999
	}
	handle /webhooks/* {
		reverse_proxy api:9999
	}
	handle {
		reverse_proxy web:3000
	}
}
```

And for the API behind it:

- `BETTER_AUTH_URL=https://example.co.ke` and `ROOT_DOMAIN=example.co.ke`. The
  links in emails open this app at the school's own address.
- `MPESA_C2B_BASE_URL=https://example.co.ke`, if the callbacks come this way.
- `TRUST_PROXY_HOPS=1`, with the API reachable only through the proxy. Without
  it everybody shares one rate limit.

It needs a browser from about 2023 on (Chrome or Edge 111, Safari 16.4,
Firefox 128).
