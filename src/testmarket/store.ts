import { hashPassword, randomToken, sha256Hex } from '../shared/crypto.js';
import { newId } from '../shared/ids.js';

/**
 * In-memory state of testmarket, the marketplace-like app WE own. It stands in for an external platform so the
 * Dreidas worker can be tested end to end. Passing tests here prove our engineering, not Marketplace viability.
 */

export interface TmUser {
  userId: string;
  username: string;
  displayName: string;
  passwordHash: string;
  challenged: boolean;
}

export interface TmPhoto {
  photoId: string;
  sha256: string;
  contentType: string;
  bytes: Buffer;
}

export type TmListingStatus = 'ACTIVE' | 'SOLD';

export interface TmListingFields {
  title: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  mileage: number;
  price: number;
  vin: string;
  stock: string;
  description: string;
}

export interface TmListing extends TmListingFields {
  listingId: string;
  ownerUserId: string;
  photoIds: string[];
  status: TmListingStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TmThread {
  threadId: string;
  listingId: string;
  sellerUserId: string;
  buyerName: string;
  createdAt: string;
}

export interface TmMessage {
  messageId: string;
  threadId: string;
  direction: 'BUYER' | 'SELLER';
  body: string;
  sentAt: string;
}

export const SESSION_SECONDS = 30 * 24 * 3600;

export class TestmarketStore {
  readonly users = new Map<string, TmUser>();
  readonly sessions = new Map<string, { userId: string; expiresAt: number }>();
  readonly listings = new Map<string, TmListing>();
  readonly photos = new Map<string, TmPhoto>();
  readonly threads = new Map<string, TmThread>();
  readonly messages: TmMessage[] = [];

  createUser(input: { username: string; password: string; displayName?: string }): TmUser {
    if (this.findUserByUsername(input.username)) throw new Error(`user ${input.username} exists`);
    const user: TmUser = {
      userId: newId('tmu'),
      username: input.username,
      displayName: input.displayName ?? input.username,
      passwordHash: hashPassword(input.password),
      challenged: false,
    };
    this.users.set(user.userId, user);
    return user;
  }

  findUserByUsername(username: string): TmUser | undefined {
    return [...this.users.values()].find((u) => u.username === username);
  }

  createSession(userId: string): string {
    const sid = randomToken();
    this.sessions.set(sid, { userId, expiresAt: Date.now() + SESSION_SECONDS * 1000 });
    return sid;
  }

  userForSession(sid: string): TmUser | undefined {
    const session = this.sessions.get(sid);
    if (!session || session.expiresAt < Date.now()) return undefined;
    return this.users.get(session.userId);
  }

  revokeSessions(userId: string): number {
    let count = 0;
    for (const [sid, session] of this.sessions) {
      if (session.userId === userId) {
        this.sessions.delete(sid);
        count++;
      }
    }
    return count;
  }

  addPhoto(contentType: string, bytes: Buffer): TmPhoto {
    const photo: TmPhoto = { photoId: newId('tmp'), sha256: sha256Hex(bytes), contentType, bytes };
    this.photos.set(photo.photoId, photo);
    return photo;
  }

  createListing(ownerUserId: string, fields: TmListingFields, photos: TmPhoto[]): TmListing {
    const now = new Date().toISOString();
    const listing: TmListing = {
      ...fields,
      listingId: newId('tml'),
      ownerUserId,
      photoIds: photos.map((p) => p.photoId),
      status: 'ACTIVE',
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.listings.set(listing.listingId, listing);
    return listing;
  }

  updateListing(listing: TmListing, fields: TmListingFields, photos: TmPhoto[]): TmListing {
    Object.assign(listing, fields);
    if (photos.length > 0) listing.photoIds = photos.map((p) => p.photoId);
    listing.version += 1;
    listing.updatedAt = new Date().toISOString();
    return listing;
  }

  retireListing(listing: TmListing): TmListing {
    if (listing.status !== 'SOLD') {
      listing.status = 'SOLD';
      listing.version += 1;
      listing.updatedAt = new Date().toISOString();
    }
    return listing;
  }

  listingsOwnedBy(userId: string): TmListing[] {
    return [...this.listings.values()].filter((l) => l.ownerUserId === userId);
  }

  photosFor(listing: TmListing): TmPhoto[] {
    return listing.photoIds.map((id) => this.photos.get(id)).filter((p): p is TmPhoto => p !== undefined);
  }

  addBuyerMessage(input: { listingId: string; buyerName: string; body: string; threadId?: string }): TmMessage {
    const listing = this.listings.get(input.listingId);
    if (!listing) throw new Error('no such listing');
    let thread = input.threadId ? this.threads.get(input.threadId) : undefined;
    if (!thread) {
      thread = {
        threadId: newId('tmt'),
        listingId: listing.listingId,
        sellerUserId: listing.ownerUserId,
        buyerName: input.buyerName,
        createdAt: new Date().toISOString(),
      };
      this.threads.set(thread.threadId, thread);
    }
    return this.addMessage(thread.threadId, 'BUYER', input.body);
  }

  addMessage(threadId: string, direction: TmMessage['direction'], body: string): TmMessage {
    const message: TmMessage = { messageId: newId('tmm'), threadId, direction, body, sentAt: new Date().toISOString() };
    this.messages.push(message);
    return message;
  }

  threadsForSeller(userId: string): TmThread[] {
    return [...this.threads.values()].filter((t) => t.sellerUserId === userId);
  }

  messagesIn(threadId: string): TmMessage[] {
    return this.messages.filter((m) => m.threadId === threadId);
  }

  /** Ground truth for tests. Photo bytes are left out. */
  snapshot() {
    return {
      users: [...this.users.values()].map(({ userId, username, challenged }) => ({ userId, username, challenged })),
      listings: [...this.listings.values()],
      photos: [...this.photos.values()].map(({ photoId, sha256, contentType }) => ({ photoId, sha256, contentType })),
      threads: [...this.threads.values()],
      messages: [...this.messages],
    };
  }
}
