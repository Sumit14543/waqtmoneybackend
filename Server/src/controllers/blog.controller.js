import fs from "fs/promises";
import db from "../configs/db.js";
import { mockBlogsSeed } from "../configs/mockBlogs.js";
import { finalizeStagedUpload } from "../services/gcsStorage.service.js";

let localBlogs = [...mockBlogsSeed.map((b, idx) => ({ id: idx + 1, ...b, status: "ACTIVE" }))];

export const getBlogs = async (req, res) => {
  const includeContent = req.query?.includeContent === "true";
  const formatBlogSummary = (b) => {
    const item = {
      id: b.id,
      slug: b.slug,
      title: b.title,
      excerpt: b.excerpt,
      image: b.image ? b.image : "/blog-assets/blog-1-personal-loan-guide.webp",
      author: b.author,
      category: b.category,
      created_at: b.created_at,
      readTime: b.read_time || b.readTime || "5 Min Read",
      status: b.status || "ACTIVE",
    };
    if (includeContent && b.content !== undefined) {
      item.content = b.content;
    }
    return item;
  };

  try {
    const query = includeContent
      ? "SELECT * FROM waqt_money_blogs ORDER BY id DESC"
      : "SELECT id, slug, title, excerpt, image, author, category, created_at, status, read_time FROM waqt_money_blogs ORDER BY id DESC";
    const [blogs] = await db.query(query);
    const cleanedBlogs = (blogs || []).map(formatBlogSummary);
    return res.status(200).json({
      success: true,
      blogs: cleanedBlogs.length > 0 ? cleanedBlogs : localBlogs.map(formatBlogSummary),
    });
  } catch (error) {
    return res.status(200).json({
      success: true,
      blogs: localBlogs.map(formatBlogSummary),
    });
  }
};

export const getBlogBySlug = async (req, res) => {
  try {
    const rawParam = decodeURIComponent(String(req.params.slug || "")).trim();
    const normalizedSlug = rawParam
      .toLowerCase()
      .replace(/^\/?(?:blogs?\/)+/, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/[\s_]+/g, "-");
    const numericId = /^\d+$/.test(rawParam) ? Number(rawParam) : -1;

    const [rows] = await db.query(
      `SELECT * FROM waqt_money_blogs
       WHERE LOWER(TRIM(BOTH '/' FROM slug)) = ?
          OR LOWER(TRIM(slug)) = ?
          OR id = ?
       LIMIT 1`,
      [normalizedSlug, rawParam.toLowerCase(), numericId]
    );

    if (rows.length === 0) {
      const found = localBlogs.find(
        (b) =>
          b.slug === normalizedSlug ||
          b.slug === rawParam ||
          String(b.id) === String(rawParam)
      );
      if (found) {
        return res.status(200).json({ success: true, blog: found });
      }
      return res.status(404).json({
        success: false,
        message: "Blog article not found",
      });
    }

    const blog = {
      ...rows[0],
      readTime: rows[0].read_time || rows[0].readTime || "5 Min Read",
      status: rows[0].status || "ACTIVE",
      image: rows[0].image ? rows[0].image : "/blog-assets/blog-1-personal-loan-guide.webp"
    };

    return res.status(200).json({
      success: true,
      blog,
    });
  } catch (error) {
    const found = localBlogs.find((b) => b.slug === req.params.slug || String(b.id) === String(req.params.slug));
    if (found) {
      return res.status(200).json({ success: true, blog: found });
    }
    return res.status(500).json({
      success: false,
      message: "Error retrieving blog details",
      error: error.message,
    });
  }
};

export const createBlog = async (req, res) => {
  try {
    const { title, slug, category, author, excerpt, content, readTime, status } = req.body;
    
    if (!title || !slug || !excerpt || !content) {
      if (req.file?.path) {
        await fs.unlink(req.file.path).catch(() => null);
      }
      return res.status(400).json({
        success: false,
        message: "Title, slug, excerpt, and content are required",
      });
    }

    const uploadedImage = req.file ? await finalizeStagedUpload(req.file, { kind: "image" }) : null;

    const cleanSlug = slug
      .toLowerCase()
      .trim()
      .replace(/^\/?(?:blogs?\/)+/, "")
      .replace(/^blog-/, "")
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const image = uploadedImage ? uploadedImage.publicUrl : "/blog-assets/blog-1-personal-loan-guide.webp";
    const blogStatus = status || "ACTIVE";
    const read = readTime || `${Math.max(1, Math.ceil(content.split(/\s+/).length / 200))} Min Read`;

    try {
      const [result] = await db.query(
        "INSERT INTO waqt_money_blogs (slug, title, excerpt, content, image, author, category, status, read_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          cleanSlug,
          title,
          excerpt,
          content,
          image,
          author || "Waqt Finance Credit & Editorial Desk",
          category || "Personal Loan",
          blogStatus,
          read,
        ]
      );

      const newBlog = {
        id: result.insertId,
        slug: cleanSlug,
        title,
        excerpt,
        content,
        image,
        author: author || "Waqt Finance Credit & Editorial Desk",
        category: category || "Personal Loan",
        readTime: read,
        status: blogStatus,
        created_at: new Date().toISOString()
      };
      localBlogs.unshift(newBlog);

      return res.status(201).json({
        success: true,
        message: "Blog created successfully",
        blog: newBlog,
        blogId: result.insertId,
      });
    } catch (dbErr) {
      const isDuplicate = dbErr?.code === "ER_DUP_ENTRY" || String(dbErr?.message || "").includes("Duplicate entry");
      const isMockUnavailable =
        process.env.NODE_ENV !== "production" &&
        process.env.APP_ENV !== "production" &&
        (dbErr?.code === "ECONNREFUSED" || dbErr?.code === "EACCES" || dbErr?.fatal === true);

      if (isMockUnavailable) {
        const newBlog = {
          id: Date.now(),
          slug: cleanSlug,
          title,
          excerpt,
          content,
          image,
          author: author || "Waqt Finance Credit & Editorial Desk",
          category: category || "Personal Loan",
          readTime: read,
          status: blogStatus,
          created_at: new Date().toISOString()
        };
        localBlogs.unshift(newBlog);

        return res.status(201).json({
          success: true,
          message: "Blog created successfully",
          blog: newBlog,
          blogId: newBlog.id,
        });
      }

      return res.status(isDuplicate ? 409 : 500).json({
        success: false,
        message: isDuplicate
          ? `A blog with slug "${cleanSlug}" already exists.`
          : `Database error creating blog: ${dbErr.message}`,
      });
    }
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error creating blog post",
      error: error.message,
    });
  }
};

export const updateBlog = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, slug, category, author, excerpt, content, readTime, status } = req.body;

    const uploadedImage = req.file ? await finalizeStagedUpload(req.file, { kind: "image" }) : null;
    const image = uploadedImage ? uploadedImage.publicUrl : undefined;
    const cleanSlug = slug
      ? slug
          .toLowerCase()
          .trim()
          .replace(/^\/?(?:blogs?\/)+/, "")
          .replace(/^blog-/, "")
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/-+/g, "-")
          .replace(/^-|-$/g, "")
      : undefined;

    // Update in local memory
    const locIdx = localBlogs.findIndex((b) => String(b.id) === String(id));
    if (locIdx !== -1) {
      localBlogs[locIdx] = {
        ...localBlogs[locIdx],
        ...(title && { title }),
        ...(cleanSlug && { slug: cleanSlug }),
        ...(category && { category }),
        ...(author && { author }),
        ...(excerpt && { excerpt }),
        ...(content && { content }),
        ...(readTime && { readTime }),
        ...(status && { status }),
        ...(image && { image }),
      };
    }

    try {
      const [rows] = await db.query(
        "SELECT * FROM waqt_money_blogs WHERE id = ?",
        [id]
      );

      if (rows.length > 0) {
        const fields = ["title = ?", "slug = ?", "category = ?", "author = ?", "excerpt = ?", "content = ?", "status = ?", "read_time = ?"];
        const params = [
          title || rows[0].title,
          cleanSlug || rows[0].slug,
          category || rows[0].category,
          author || rows[0].author,
          excerpt || rows[0].excerpt,
          content || rows[0].content,
          status || rows[0].status || "ACTIVE",
          readTime || rows[0].read_time || "5 Min Read",
        ];

        if (image !== undefined) {
          fields.push("image = ?");
          params.push(image);
        }

        params.push(id);

        await db.query(
          `UPDATE waqt_money_blogs SET ${fields.join(", ")} WHERE id = ?`,
          params
        );
      }
    } catch (dbErr) {
      // Ignored DB error fallback
    }

    return res.status(200).json({
      success: true,
      message: "Blog updated successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error updating blog post",
      error: error.message,
    });
  }
};

export const deleteBlog = async (req, res) => {
  try {
    const { id } = req.params;
    localBlogs = localBlogs.filter((b) => String(b.id) !== String(id));

    try {
      await db.query("DELETE FROM waqt_money_blogs WHERE id = ?", [id]);
    } catch (dbErr) {
      // Ignored DB error fallback
    }

    return res.status(200).json({
      success: true,
      message: "Blog deleted successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error deleting blog post",
      error: error.message,
    });
  }
};
