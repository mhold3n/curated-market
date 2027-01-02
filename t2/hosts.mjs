import crypto from 'node:crypto';

/** The address as Git hosts show it, without `.git`, is the same repository. */
export const whole = (address) => (typeof address === 'string' && /^https:\/\/[^/]+\/[^?#]+$/.test(address) ? address.replace(/\/+$/, '').replace(/(\.git)?$/, '.git') : address);

/** One name for each repository. Its last part alone is often the same: many are called `skills`. */
export function sourceOf(address) {
  const { host, pathname } = new URL(address);
  const name = pathname.toLowerCase().replace(/\.git$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 50).replace(/-+$/, '');
  return `${name}-${crypto.createHash('sha256').update(`${host}${pathname}`.toLowerCase()).digest('hex').slice(0, 8)}`.replace(/^-/, '');
}

/** Why this address of a repository may not be fetched, or nothing. T2's own programs must not be reachable through it. */
export function allowed(address, hosts) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return 'git_url is the HTTPS address of a repository';
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !/\.git$/.test(url.pathname)) return 'git_url is an HTTPS address that ends in .git, with no name or password in it';
  return hosts.includes(url.hostname) ? '' : `${url.hostname} is not one of the places that Max allows: ${hosts.join(', ')}`;
}
