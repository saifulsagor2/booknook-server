import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { ObjectId } from "mongodb";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import test from "node:test";
import { createApp } from "../src/app.js";
import { API_JWT_AUDIENCE } from "../src/config/auth.js";
import { createBooksRouter } from "../src/routes/books.js";
import { errorHandler } from "../src/middleware/error-handler.js";

function createMemoryCollection() {
  const documents = [];
  const matches = (document, filter) =>
    (!filter._id || document._id.equals(filter._id)) &&
    (!filter.ownerId || document.ownerId === filter.ownerId) &&
    (!Object.hasOwn(filter, "isShared") || document.isShared === filter.isShared);

  return {
    find(filter) {
      return {
        sort() {
          return this;
        },
        async toArray() {
          return documents.filter((document) => matches(document, filter));
        },
      };
    },
    async findOne(filter) {
      return documents.find((document) => matches(document, filter)) ?? null;
    },
    async insertOne(document) {
      const inserted = { ...document, _id: new ObjectId() };
      documents.push(inserted);
      return { insertedId: inserted._id };
    },
    async updateOne(filter, update) {
      const document = documents.find((item) => matches(item, filter));
      if (!document) {
        return { matchedCount: 0 };
      }
      Object.assign(document, update.$set);
      return { matchedCount: 1 };
    },
    async deleteOne(filter) {
      const index = documents.findIndex((document) => matches(document, filter));
      if (index === -1) {
        return { deletedCount: 0 };
      }
      documents.splice(index, 1);
      return { deletedCount: 1 };
    },
  };
}

async function startBooksServer(t, collection, options = {}) {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/books",
    createBooksRouter({
      collection,
      ...options,
      authenticate(req, res, next) {
        const userId = req.get("authorization")?.match(/^Bearer (reader-\w+)$/)?.[1];
        if (!userId) {
          return res.status(401).json({ message: "Authentication is required." });
        }
        req.auth = {
          userId,
          name: userId,
          email: `${userId}@booknook.test`,
        };
        return next();
      },
    }),
  );
  app.use(errorHandler);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return `http://127.0.0.1:${server.address().port}/api/books`;
}

async function startIntegratedBooksServer(t, collection) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.use = "sig";
  jwk.alg = "RS256";
  jwk.kid = "booknook-next-auth-books";

  const jwksApp = express();
  jwksApp.get("/api/auth/jwks", (_req, res) => {
    res.json({ keys: [jwk] });
  });
  const jwksServer = jwksApp.listen(0, "127.0.0.1");
  await once(jwksServer, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        jwksServer.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  const issuer = `http://127.0.0.1:${jwksServer.address().port}`;
  const token = await new SignJWT({
    email: "reader@booknook.test",
    name: "BookNook Reader",
  })
    .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
    .setSubject("reader-next")
    .setIssuer(issuer)
    .setAudience(API_JWT_AUDIENCE)
    .setExpirationTime("5m")
    .sign(privateKey);

  const app = createApp("http://localhost:3000", {
    config: { betterAuthUrl: issuer },
    database: { collection: () => collection },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token,
  };
}

function jsonHeaders(userId) {
  return {
    Authorization: `Bearer ${userId}`,
    "Content-Type": "application/json",
  };
}

test("the integrated books route parses JSON after Next BetterAuth JWT verification", async (t) => {
  const { baseUrl, token } = await startIntegratedBooksServer(
    t,
    createMemoryCollection(),
  );

  const response = await fetch(`${baseUrl}/api/books`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: "A Test Book",
      author: "A. Reader",
      category: "Others",
    }),
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).book.title, "A Test Book");
});

test("book list and details are public without exposing private books", async (t) => {
  const url = await startBooksServer(t, createMemoryCollection());
  const privateResponse = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Private Shelf",
      author: "A. Reader",
      category: "Fiction",
    }),
  });
  const { book: privateBook } = await privateResponse.json();

  const sharedResponse = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Shared Shelf",
      author: "A. Reader",
      category: "Fiction",
      isShared: true,
      availableCopies: 1,
    }),
  });
  const { book: sharedBook } = await sharedResponse.json();

  const publicListResponse = await fetch(url);
  assert.equal(publicListResponse.status, 200);
  assert.deepEqual(
    (await publicListResponse.json()).books.map((book) => book.id),
    [sharedBook.id],
  );

  const publicSharedDetails = await fetch(`${url}/${sharedBook.id}`);
  assert.equal(publicSharedDetails.status, 200);
  assert.equal((await publicSharedDetails.json()).book.canBorrow, false);

  const publicPrivateDetails = await fetch(`${url}/${privateBook.id}`);
  assert.equal(publicPrivateDetails.status, 404);

  const publicCatalogResponse = await fetch(`${url}/catalog`);
  assert.equal(publicCatalogResponse.status, 401);

  const publicCreateResponse = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Unauthenticated Book",
      author: "A. Reader",
      category: "Fiction",
    }),
  });
  assert.equal(publicCreateResponse.status, 401);

  const publicUpdateResponse = await fetch(`${url}/${sharedBook.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Changed title" }),
  });
  assert.equal(publicUpdateResponse.status, 401);

  const publicDeleteResponse = await fetch(`${url}/${sharedBook.id}`, {
    method: "DELETE",
  });
  assert.equal(publicDeleteResponse.status, 401);
});

test("shared book responses expose creator email only to the owner", async (t) => {
  const url = await startBooksServer(t, createMemoryCollection());
  const createdResponse = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Shared Shelf",
      author: "A. Reader",
      category: "Fiction",
      isShared: true,
      availableCopies: 1,
    }),
  });
  assert.equal(createdResponse.status, 201);
  const { book: createdBook } = await createdResponse.json();
  assert.equal(createdBook.ownerEmail, "reader-one@booknook.test");

  const publicListResponse = await fetch(url);
  const { books: publicBooks } = await publicListResponse.json();
  assert.equal(publicBooks[0].ownerName, "reader-one");
  assert.equal("ownerEmail" in publicBooks[0], false);

  const publicDetailsResponse = await fetch(`${url}/${createdBook.id}`);
  const { book: publicDetails } = await publicDetailsResponse.json();
  assert.equal(publicDetails.ownerName, "reader-one");
  assert.equal("ownerEmail" in publicDetails, false);

  const otherReaderCatalogResponse = await fetch(`${url}/catalog`, {
    headers: jsonHeaders("reader-two"),
  });
  const { books: otherReaderBooks } = await otherReaderCatalogResponse.json();
  assert.equal(otherReaderBooks[0].ownerName, "reader-one");
  assert.equal("ownerEmail" in otherReaderBooks[0], false);

  const ownerDetailsResponse = await fetch(`${url}/${createdBook.id}`, {
    headers: jsonHeaders("reader-one"),
  });
  const { book: ownerDetails } = await ownerDetailsResponse.json();
  assert.equal(ownerDetails.ownerEmail, "reader-one@booknook.test");
});

test("authenticated book CRUD remains scoped to the owning user", async (t) => {
  const url = await startBooksServer(t, createMemoryCollection());

  const createdResponse = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "The Quiet Between Tides",
      author: "Mira Ellery",
      category: "Fiction",
      description: "A story by the sea.",
    }),
  });
  assert.equal(createdResponse.status, 201);
  const { book: createdBook } = await createdResponse.json();
  assert.equal(createdBook.title, "The Quiet Between Tides");
  assert.equal(createdBook.description, "A story by the sea.");
  assert.equal("ownerId" in createdBook, false);

  const ownerDetailsResponse = await fetch(`${url}/${createdBook.id}`, {
    headers: jsonHeaders("reader-one"),
  });
  assert.equal(ownerDetailsResponse.status, 200);
  assert.equal((await ownerDetailsResponse.json()).book.id, createdBook.id);

  const privateDetailsResponse = await fetch(`${url}/${createdBook.id}`, {
    headers: jsonHeaders("reader-two"),
  });
  assert.equal(privateDetailsResponse.status, 404);

  const ownerBooksResponse = await fetch(url, {
    headers: jsonHeaders("reader-one"),
  });
  assert.deepEqual((await ownerBooksResponse.json()).books.map((book) => book.id), [
    createdBook.id,
  ]);
  const otherReaderBooksResponse = await fetch(url, {
    headers: jsonHeaders("reader-two"),
  });
  assert.deepEqual((await otherReaderBooksResponse.json()).books, []);

  const otherReaderUpdate = await fetch(`${url}/${createdBook.id}`, {
    method: "PATCH",
    headers: jsonHeaders("reader-two"),
    body: JSON.stringify({ title: "Changed title" }),
  });
  assert.equal(otherReaderUpdate.status, 404);
  const otherReaderDelete = await fetch(`${url}/${createdBook.id}`, {
    method: "DELETE",
    headers: jsonHeaders("reader-two"),
  });
  assert.equal(otherReaderDelete.status, 404);

  const updatedResponse = await fetch(`${url}/${createdBook.id}`, {
    method: "PATCH",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({ title: "The Quiet Between Tides (Revised)" }),
  });
  assert.equal(updatedResponse.status, 200);
  assert.equal(
    (await updatedResponse.json()).book.title,
    "The Quiet Between Tides (Revised)",
  );

  const deletedResponse = await fetch(`${url}/${createdBook.id}`, {
    method: "DELETE",
    headers: jsonHeaders("reader-one"),
  });
  assert.equal(deletedResponse.status, 204);
  assert.deepEqual((await (await fetch(url, { headers: jsonHeaders("reader-one") })).json()).books, []);
});

test("book creation validates fields and does not accept a client-supplied owner", async (t) => {
  const url = await startBooksServer(t, createMemoryCollection());

  const missingTitle = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({ title: " ", author: "Mira Ellery", category: "Fiction" }),
  });
  assert.equal(missingTitle.status, 400);
  assert.equal((await missingTitle.json()).message, "Title is required.");

  const clientOwner = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "A Map of Small Things",
      author: "Jonah Wren",
      category: "Fiction",
      ownerId: "reader-two",
    }),
  });
  assert.equal(clientOwner.status, 400);
  assert.equal(
    (await clientOwner.json()).message,
    "The book contains an unsupported field.",
  );

  const invalidId = await fetch(`${url}/not-an-object-id`, {
    method: "DELETE",
    headers: jsonHeaders("reader-one"),
  });
  assert.equal(invalidId.status, 404);
});

test("only explicitly shared books appear in the authenticated catalog", async (t) => {
  const url = await startBooksServer(t, createMemoryCollection());
  const privateBookResponse = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Private Shelf",
      author: "A. Reader",
      category: "Fiction",
    }),
  });
  const { book: privateBook } = await privateBookResponse.json();
  assert.equal(privateBook.isShared, false);
  assert.equal(privateBook.availableCopies, 0);

  const sharedBookResponse = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Shared Shelf",
      author: "A. Reader",
      category: "Fiction",
      isShared: true,
      availableCopies: 2,
    }),
  });
  assert.equal(sharedBookResponse.status, 201);
  const { book: sharedBook } = await sharedBookResponse.json();

  const catalogResponse = await fetch(`${url}/catalog`, {
    headers: jsonHeaders("reader-two"),
  });
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  assert.deepEqual(catalog.books.map((book) => book.id), [sharedBook.id]);
  assert.equal(catalog.books[0].canBorrow, true);

  const sharedDetails = await fetch(`${url}/${sharedBook.id}`, {
    headers: jsonHeaders("reader-two"),
  });
  assert.equal(sharedDetails.status, 200);
  assert.equal((await sharedDetails.json()).book.id, sharedBook.id);

  const privateDetails = await fetch(`${url}/catalog/${privateBook.id}`, {
    headers: jsonHeaders("reader-two"),
  });
  assert.equal(privateDetails.status, 404);

  const invalidCopies = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Invalid Copies",
      author: "A. Reader",
      category: "Fiction",
      availableCopies: -1,
    }),
  });
  assert.equal(invalidCopies.status, 400);

  const unavailableAboveTotal = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Invalid Total",
      author: "A. Reader",
      category: "Fiction",
      totalCopies: 1,
      availableCopies: 2,
    }),
  });
  assert.equal(unavailableAboveTotal.status, 400);
});

test("a book with an active loan cannot be removed", async (t) => {
  const url = await startBooksServer(t, createMemoryCollection(), {
    borrowsCollection: { findOne: async () => ({ status: "active" }) },
  });
  const createdResponse = await fetch(url, {
    method: "POST",
    headers: jsonHeaders("reader-one"),
    body: JSON.stringify({
      title: "Currently Borrowed",
      author: "A. Reader",
      category: "Fiction",
    }),
  });
  const { book } = await createdResponse.json();

  const otherReaderDelete = await fetch(`${url}/${book.id}`, {
    method: "DELETE",
    headers: jsonHeaders("reader-two"),
  });
  assert.equal(otherReaderDelete.status, 404);

  const response = await fetch(`${url}/${book.id}`, {
    method: "DELETE",
    headers: jsonHeaders("reader-one"),
  });
  assert.equal(response.status, 409);
});
