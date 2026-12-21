import type { TmListing, TmMessage, TmPhoto, TmThread, TmUser } from './store.js';

/**
 * HTML for testmarket. The `data-testid` and `data-*` attributes are the contract the worker's testmarket adapter
 * reads; change them together with src/worker/adapters/testmarket.ts.
 */

export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function layout(title: string, user: TmUser | null, body: string): string {
  const nav = user
    ? `<nav><span data-testid="current-user">${esc(user.username)}</span> · <a href="/listings/mine">My listings</a> · <a href="/listings/new">New listing</a> · <a href="/inbox">Inbox</a></nav>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} · testmarket</title>
<style>body{font:15px system-ui,sans-serif;margin:24px;max-width:860px}label{display:block;margin:8px 0}
input,textarea{font:inherit;width:100%;max-width:520px}table{border-collapse:collapse}td,th{padding:4px 8px;border-bottom:1px solid #ddd}
.note{color:#7a5b00;background:#fff6d6;padding:6px 10px}</style></head>
<body><p class="note">testmarket is an owned test application, not Facebook Marketplace.</p>${nav}<main>${body}</main></body></html>`;
}

export function loginPage(opts: { error?: string; next?: string }): string {
  return layout(
    'Sign in',
    null,
    `<h1>Sign in</h1>${opts.error ? `<p data-testid="login-error">${esc(opts.error)}</p>` : ''}
<form method="post" action="/login" data-testid="login-form">
<input type="hidden" name="next" value="${esc(opts.next ?? '')}">
<label>Username <input name="username" autocomplete="username"></label>
<label>Password <input name="password" type="password" autocomplete="current-password"></label>
<button type="submit" data-testid="login-submit">Sign in</button></form>`,
  );
}

export function securityCheckPage(user: TmUser): string {
  return layout(
    'Security check',
    user,
    `<h1 data-testid="security-check">Security check required</h1>
<p>We need to confirm it's really you before you continue. Only the account owner can complete this check.</p>`,
  );
}

export function errorPage(status: number, message: string): string {
  return layout(`Error ${status}`, null, `<h1 data-testid="error" data-status="${status}">Error ${status}</h1><p>${esc(message)}</p>`);
}

export function myListingsPage(user: TmUser, listings: TmListing[]): string {
  const rows = listings
    .map(
      (l) =>
        `<tr data-testid="listing-row" data-listing-id="${esc(l.listingId)}" data-vin="${esc(l.vin)}" data-stock="${esc(l.stock)}" data-status="${esc(l.status)}" data-version="${l.version}">` +
        `<td><a href="/listings/${esc(l.listingId)}">${esc(l.title)}</a></td><td>$${esc(l.price)}</td><td>${esc(l.status)}</td></tr>`,
    )
    .join('');
  return layout('My listings', user, `<h1>My listings</h1><table data-testid="my-listings"><tbody>${rows}</tbody></table>`);
}

export function listingFormPage(user: TmUser, listing?: TmListing): string {
  const v = (key: keyof TmListing) => esc(listing ? listing[key] : '');
  const action = listing ? `/listings/${esc(listing.listingId)}` : '/listings';
  const field = (name: string, label: string, type = 'text') =>
    `<label>${label} <input name="${name}" type="${type}" value="${v(name as keyof TmListing)}"></label>`;
  return layout(
    listing ? 'Edit listing' : 'New listing',
    user,
    `<h1>${listing ? 'Edit listing' : 'New listing'}</h1>
<form method="post" action="${action}" enctype="multipart/form-data" data-testid="listing-form">
${field('title', 'Title')}${field('year', 'Year', 'number')}${field('make', 'Make')}${field('model', 'Model')}${field('trim', 'Trim')}
${field('mileage', 'Mileage', 'number')}${field('price', 'Price (USD)', 'number')}${field('vin', 'VIN')}${field('stock', 'Stock number')}
<label>Description <textarea name="description" rows="5">${v('description')}</textarea></label>
<label>Photos <input name="photos" type="file" accept="image/*" multiple></label>
<button type="submit" data-testid="listing-submit">${listing ? 'Save changes' : 'Publish listing'}</button></form>`,
  );
}

export function listingPage(user: TmUser, listing: TmListing, photos: TmPhoto[]): string {
  const owner = listing.ownerUserId === user.userId;
  const photoTags = photos
    .map((p) => `<img data-testid="listing-photo" data-sha256="${esc(p.sha256)}" src="/photos/${esc(p.photoId)}" width="160" alt="">`)
    .join('');
  const actions =
    owner && listing.status === 'ACTIVE'
      ? `<p><a href="/listings/${esc(listing.listingId)}/edit" data-testid="edit-link">Edit</a></p>
<form method="post" action="/listings/${esc(listing.listingId)}/retire"><button type="submit" data-testid="retire-submit">Mark as sold</button></form>`
      : '';
  return layout(
    listing.title,
    user,
    `<article data-testid="listing" data-listing-id="${esc(listing.listingId)}" data-status="${esc(listing.status)}" data-version="${listing.version}"
 data-vin="${esc(listing.vin)}" data-stock="${esc(listing.stock)}" data-price="${esc(listing.price)}" data-mileage="${esc(listing.mileage)}"
 data-year="${esc(listing.year)}" data-make="${esc(listing.make)}" data-model="${esc(listing.model)}" data-trim="${esc(listing.trim)}">
<h1 data-testid="listing-title">${esc(listing.title)}</h1>
<p>$${esc(listing.price)} · ${esc(listing.mileage)} miles · ${esc(listing.status)}</p>
<div data-testid="listing-description" style="white-space:pre-wrap">${esc(listing.description)}</div>
<div>${photoTags}</div>${actions}</article>`,
  );
}

export function inboxPage(user: TmUser, threads: { thread: TmThread; last?: TmMessage }[]): string {
  const rows = threads
    .map(
      ({ thread, last }) =>
        `<li data-testid="thread-row" data-thread-id="${esc(thread.threadId)}" data-listing-id="${esc(thread.listingId)}" data-buyer="${esc(thread.buyerName)}">` +
        `<a href="/inbox/${esc(thread.threadId)}">${esc(thread.buyerName)}</a>: ${esc(last?.body ?? '')}</li>`,
    )
    .join('');
  return layout('Inbox', user, `<h1>Inbox</h1><ul data-testid="threads">${rows}</ul>`);
}

export function threadPage(user: TmUser, thread: TmThread, messages: TmMessage[]): string {
  const items = messages
    .map(
      (m) =>
        `<li data-testid="message" data-message-id="${esc(m.messageId)}" data-direction="${m.direction}" data-sent-at="${esc(m.sentAt)}">` +
        `<b>${m.direction === 'BUYER' ? esc(thread.buyerName) : 'You'}:</b> <span class="body">${esc(m.body)}</span></li>`,
    )
    .join('');
  return layout(
    `Conversation with ${thread.buyerName}`,
    user,
    `<h1 data-testid="thread" data-thread-id="${esc(thread.threadId)}" data-listing-id="${esc(thread.listingId)}" data-buyer="${esc(thread.buyerName)}">${esc(thread.buyerName)}</h1>
<ol data-testid="messages">${items}</ol>
<form method="post" action="/inbox/${esc(thread.threadId)}/reply" data-testid="reply-form">
<label>Reply <textarea name="body" rows="3"></textarea></label><button type="submit" data-testid="reply-submit">Send</button></form>`,
  );
}
