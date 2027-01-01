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
