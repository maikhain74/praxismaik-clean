import {
  getCollection as astroGetCollection,
  render as astroRender,
  type CollectionEntry,
  type CollectionKey,
} from "astro:content";

type CompatibleEntry<C extends CollectionKey> =
  CollectionEntry<C> & {
    slug: string;
    render: () => ReturnType<typeof astroRender>;
  };

export async function getCollection<C extends CollectionKey>(
  collection: C,
  filter?: (entry: CompatibleEntry<C>) => unknown
): Promise<CompatibleEntry<C>[]> {
  const entries = await astroGetCollection(collection);

  const compatibleEntries = entries.map((entry) => {
    const prefix = `src/content/${collection}/`;
    const filePath = entry.filePath?.replace(/\\/g, "/");

    if (!filePath || !filePath.startsWith(prefix)) {
      throw new Error(
        `Unerwarteter Content-Dateipfad: ${collection}/${entry.id}`
      );
    }

    return {
      ...entry,
      id: filePath.slice(prefix.length),
      slug: entry.id,
      render: () => astroRender(entry),
    } as CompatibleEntry<C>;
  });

  return filter
    ? compatibleEntries.filter(filter)
    : compatibleEntries;
}

export function render<C extends CollectionKey>(
  entry: CompatibleEntry<C>
) {
  return entry.render();
}
