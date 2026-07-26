/**
 * In-memory stand-in for BigCommerceClient.
 *
 * Only the surface writeback.ts / draft-store.ts actually call is implemented,
 * plus fault injection so failure paths (rollback, marker write failure) can be
 * exercised without a network.
 */

import type { BigCommerceClient } from "../src/bc-client";
import { BigCommerceApiError } from "../src/types";
import type {
  BCCustomField,
  BCMetafield,
  BCProduct,
  BCProductImage,
  BCProductUpdate,
  BCVariant,
} from "../src/types";

export interface FakeProduct extends BCProduct {
  images: BCProductImage[];
}

export class FakeBigCommerce {
  readonly products = new Map<number, FakeProduct>();
  readonly metafields = new Map<number, BCMetafield[]>();
  readonly calls: string[] = [];
  /** Path fragment -> error to throw on the next matching call. */
  readonly faults = new Map<string, Error | (() => Error)>();
  private nextImageId = 1000;
  private nextMetafieldId = 5000;

  addProduct(overrides: Partial<FakeProduct> & { id: number }): FakeProduct {
    const product: FakeProduct = {
      type: "physical",
      name: `Product ${overrides.id}`,
      sku: `SKU-${overrides.id}`,
      description: "",
      price: 10,
      categories: [],
      is_visible: true,
      page_title: "",
      meta_keywords: [],
      meta_description: "",
      search_keywords: "",
      images: [],
      ...overrides,
    };
    this.products.set(product.id, product);
    return product;
  }

  addImage(productId: number, overrides: Partial<BCProductImage> = {}): BCProductImage {
    const product = this.require(productId);
    const image: BCProductImage = {
      id: this.nextImageId++,
      product_id: productId,
      is_thumbnail: false,
      sort_order: product.images.length,
      description: "",
      url_standard: `https://cdn.test/${productId}-${product.images.length}.jpg`,
      ...overrides,
    };
    product.images.push(image);
    return image;
  }

  /** Make the next call whose label contains `fragment` throw. */
  failOn(fragment: string, error: Error | (() => Error)): void {
    this.faults.set(fragment, error);
  }

  private track(label: string): void {
    this.calls.push(label);
    for (const [fragment, error] of this.faults) {
      if (label.includes(fragment)) {
        this.faults.delete(fragment);
        throw typeof error === "function" ? error() : error;
      }
    }
  }

  private require(productId: number): FakeProduct {
    const product = this.products.get(productId);
    if (!product) throw new BigCommerceApiError(`product ${productId} not found`, 404);
    return product;
  }

  /* -------------------- products -------------------- */

  async getProduct(productId: number): Promise<BCProduct> {
    this.track(`getProduct:${productId}`);
    return { ...this.require(productId) };
  }

  async getProductsByIds(productIds: number[]): Promise<BCProduct[]> {
    this.track(`getProductsByIds:${productIds.join(",")}`);
    return productIds
      .map((id) => this.products.get(id))
      .filter((p): p is FakeProduct => Boolean(p))
      .map((p) => ({ ...p }));
  }

  async updateProduct(productId: number, update: BCProductUpdate): Promise<BCProduct> {
    this.track(`updateProduct:${productId}:${Object.keys(update).join(",")}`);
    const product = this.require(productId);
    Object.assign(product, update);
    return { ...product };
  }

  /* -------------------- images -------------------- */

  async listProductImages(productId: number): Promise<BCProductImage[]> {
    this.track(`listProductImages:${productId}`);
    return this.require(productId).images.map((i) => ({ ...i }));
  }

  async createProductImage(
    productId: number,
    imageUrl: string,
    options: { altText?: string; isThumbnail?: boolean; sortOrder?: number } = {}
  ): Promise<BCProductImage> {
    this.track(`createProductImage:${productId}:${imageUrl}`);
    return this.addImage(productId, {
      description: options.altText ?? "",
      is_thumbnail: options.isThumbnail ?? false,
      ...(options.sortOrder !== undefined ? { sort_order: options.sortOrder } : {}),
      url_standard: imageUrl,
    });
  }

  async uploadProductImage(
    productId: number,
    _file: { data: Buffer; filename: string; contentType: string },
    options: { altText?: string; isThumbnail?: boolean } = {}
  ): Promise<BCProductImage> {
    this.track(`uploadProductImage:${productId}`);
    return this.addImage(productId, {
      description: options.altText ?? "",
      is_thumbnail: options.isThumbnail ?? false,
    });
  }

  async updateProductImage(
    productId: number,
    imageId: number,
    update: { description?: string; is_thumbnail?: boolean; sort_order?: number }
  ): Promise<BCProductImage> {
    this.track(`updateProductImage:${productId}:${imageId}`);
    const product = this.require(productId);
    const image = product.images.find((i) => i.id === imageId);
    if (!image) throw new BigCommerceApiError(`image ${imageId} not found`, 404);
    Object.assign(image, update);
    return { ...image };
  }

  async setImageAltText(
    productId: number,
    imageId: number,
    altText: string
  ): Promise<BCProductImage> {
    return this.updateProductImage(productId, imageId, { description: altText });
  }

  async deleteProductImage(productId: number, imageId: number): Promise<void> {
    this.track(`deleteProductImage:${productId}:${imageId}`);
    const product = this.require(productId);
    const index = product.images.findIndex((i) => i.id === imageId);
    if (index < 0) throw new BigCommerceApiError(`image ${imageId} not found`, 404);
    product.images.splice(index, 1);
  }

  /* -------------------- variants -------------------- */

  async setVariantImage(
    productId: number,
    variantId: number,
    imageUrl: string
  ): Promise<BCVariant> {
    this.track(`setVariantImage:${productId}:${variantId}`);
    return { id: variantId, product_id: productId, sku: "v", image_url: imageUrl };
  }

  /* -------------------- custom fields -------------------- */

  async listCustomFields(productId: number): Promise<BCCustomField[]> {
    this.track(`listCustomFields:${productId}`);
    return this.require(productId).custom_fields ?? [];
  }

  /* -------------------- metafields -------------------- */

  async listAllMetafields(productId: number, namespace = "fotohub"): Promise<BCMetafield[]> {
    this.track(`listAllMetafields:${productId}`);
    return (this.metafields.get(productId) ?? [])
      .filter((m) => m.namespace === namespace)
      .map((m) => ({ ...m }));
  }

  async getMetafield(
    productId: number,
    key: string,
    namespace = "fotohub"
  ): Promise<BCMetafield | null> {
    this.track(`getMetafield:${productId}:${key}`);
    return (
      (this.metafields.get(productId) ?? []).find(
        (m) => m.key === key && m.namespace === namespace
      ) ?? null
    );
  }

  async setMetafield(
    productId: number,
    key: string,
    value: string,
    namespace = "fotohub",
    description?: string
  ): Promise<BCMetafield> {
    this.track(`setMetafield:${productId}:${key}`);
    const bucket = this.metafields.get(productId) ?? [];
    const existing = bucket.find((m) => m.key === key && m.namespace === namespace);
    if (existing) {
      existing.value = value;
      if (description) existing.description = description;
      this.metafields.set(productId, bucket);
      return { ...existing };
    }
    const metafield: BCMetafield = {
      id: this.nextMetafieldId++,
      key,
      value,
      namespace,
      permission_set: "app_only",
      resource_type: "product",
      resource_id: productId,
      ...(description ? { description } : {}),
    };
    bucket.push(metafield);
    this.metafields.set(productId, bucket);
    return { ...metafield };
  }

  async deleteMetafield(productId: number, metafieldId: number): Promise<void> {
    this.track(`deleteMetafield:${productId}:${metafieldId}`);
    const bucket = this.metafields.get(productId) ?? [];
    const index = bucket.findIndex((m) => m.id === metafieldId);
    if (index < 0) throw new BigCommerceApiError("metafield not found", 404);
    bucket.splice(index, 1);
    this.metafields.set(productId, bucket);
  }

  async collectStoreProductMetafields(
    namespace = "fotohub"
  ): Promise<Map<number, BCMetafield[]> | null> {
    this.track("collectStoreProductMetafields");
    const out = new Map<number, BCMetafield[]>();
    for (const [productId, bucket] of this.metafields) {
      const filtered = bucket.filter((m) => m.namespace === namespace);
      if (filtered.length > 0) out.set(productId, filtered.map((m) => ({ ...m })));
    }
    return out;
  }

  /** Count calls whose label contains a fragment. */
  countCalls(fragment: string): number {
    return this.calls.filter((c) => c.includes(fragment)).length;
  }

  /** Cast to the real client type for injection. */
  asClient(): BigCommerceClient {
    return this as unknown as BigCommerceClient;
  }
}
