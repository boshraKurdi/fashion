# Public Products API

## List categories

- **GET** `/api/v1/categories`
- Root categories are paginated as before. Each category now includes a
  `children` array containing its active direct child categories.
- Use `parentId` to list a parent's child categories; each returned category
  also includes its own active direct children.

## List products

- **GET** `/api/v1/products`
- Supports pagination, search, category, brand, shop, price, color, size, sale,
  and sorting query parameters.
- Product images remain in the `images` array. If a product has no usable image
  URL, the API returns a default image in the same shape:

```json
{
  "id": null,
  "image": "https://api.example.com/api/v1/product-placeholder.svg",
  "is_primary": true,
  "sort_order": 0,
  "is_placeholder": true
}
```

The placeholder is served by the API itself at
`GET /api/v1/product-placeholder.svg`; no external image host is required.
`id: null` and `is_placeholder: true` identify the synthetic image (it is not a
database record).

## Find similar products from an image

- **POST** `/api/v1/products/visual-search`
- Send `multipart/form-data` with one image field named `image` (or `file`).
  JPEG, PNG, and WebP are accepted, up to 5 MB. No authentication is required.
- The endpoint uses Groq vision to extract clothing attributes, then ranks
  active products from approved shops using their category, description, brand,
  and variant colors. It returns up to 12 products; `matchScore` is a relative
  attribute-match score, not a visual-embedding confidence.
- Requests are limited to 10 per IP per 15 minutes.
- Configure `GROQ_API_KEY` and optionally `GROQ_MODEL` in the environment. The
  default model is `qwen/qwen3.8-27b`.

Example response:

```json
{
  "success": true,
  "data": {
    "analysis": {
      "category": "shirt",
      "gender": "women",
      "primary_color": "black",
      "secondary_colors": [],
      "pattern": "solid",
      "style": "casual",
      "keywords": ["long sleeve"]
    },
    "products": [
      {
        "id": "123",
        "name": "Black Casual Shirt",
        "matchScore": 12,
        "images": []
      }
    ]
  },
  "meta": {
    "total": 1,
    "resultLimit": 12
  }
}
```
