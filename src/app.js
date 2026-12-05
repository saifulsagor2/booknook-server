import cors from "cors";
import express from "express";
import { errorHandler } from "./middleware/error-handler.js";
import { API_JWT_AUDIENCE } from "./config/auth.js";
import { requireAuth } from "./middleware/require-auth.js";
import { createBooksRouter } from "./routes/books.js";
import { createBorrowsRouter } from "./routes/borrows.js";

export function createApp(clientUrl = process.env.CLIENT_URL, authContext) {
  const app = express();

  app.use(
    cors({
      origin: clientUrl || false,
      credentials: true,
      methods: ["GET", "POST", "PATCH", "DELETE"],
      allowedHeaders: ["Content-Type", "Authorization"],
    }),
  );
  app.use(express.json({ limit: "8mb" }));

  let booksRouter;
  let borrowsRouter;
  if (authContext) {
    const { config, database, client } = authContext;
    const authenticate = requireAuth({
      jwksUrl: new URL("/api/auth/jwks", config.betterAuthUrl).href,
      issuer: config.betterAuthUrl,
      audience: API_JWT_AUDIENCE,
      logger: authContext.logger,
    });
    app.post("/api/uploads/image", authenticate, async (req, res) => {
      const apiKey = process.env.IMGBB_API_KEY?.trim();
      if (!apiKey) {
        return res.status(503).json({ message: "Image upload is not configured." });
      }
      const data = typeof req.body?.data === "string" ? req.body.data : "";
      const commaIndex = data.indexOf(",");
      const base64 = commaIndex >= 0 ? data.slice(commaIndex + 1) : data;
      if (!/^data:image\/(jpeg|png|webp);base64,/i.test(data) || base64.length > 7_000_000) {
        return res.status(400).json({ message: "A JPEG, PNG or WebP image smaller than 5 MB is required." });
      }

      try {
        const formData = new FormData();
        formData.set("key", apiKey);
        formData.set("image", base64);
        const response = await fetch("https://api.imgbb.com/1/upload", {
          method: "POST",
          body: formData,
        });
        const result = await response.json();
        if (!response.ok || result?.success !== true || typeof result?.data?.url !== "string") {
          return res.status(502).json({ message: "The image host rejected the upload." });
        }
        return res.status(201).json({
          url: result.data.url,
          deleteUrl: typeof result.data.delete_url === "string" ? result.data.delete_url : null,
        });
      } catch {
        return res.status(502).json({ message: "The image host could not be reached." });
      }
    });
    app.get(
      "/api/me",
      authenticate,
      (req, res) => {
        res.status(200).json({
          user: {
            id: req.auth.userId,
            email: req.auth.email,
            name: req.auth.name,
            image: req.auth.image,
          },
        });
      },
    );
    if (database) {
      const booksCollection = database.collection("books");
      const borrowsCollection = database.collection("borrows");
      booksRouter = createBooksRouter({
        collection: booksCollection,
        authenticate,
        borrowsCollection,
        client,
      });
      if (client) {
        borrowsRouter = createBorrowsRouter({
          booksCollection,
          borrowsCollection,
          client,
          authenticate,
        });
      }
    }
  }

  if (booksRouter) {
    app.use("/api/books", booksRouter);
  }
  if (borrowsRouter) {
    app.use("/api/borrows", borrowsRouter);
  }

  const healthCheck = (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "booknook-api",
    });
  };
  app.get("/", healthCheck);
  app.get("/health", healthCheck);

  app.use((_req, res) => {
    res.status(404).json({ message: "Route not found." });
  });
  app.use(errorHandler);

  return app;
}
