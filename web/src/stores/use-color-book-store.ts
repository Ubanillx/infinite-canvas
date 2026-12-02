import localforage from "localforage";
import { create } from "zustand";

import { exportColorBook, readColorBook } from "@/lib/color/ase-parser";
import { getLoadedStandardColorBook, loadStandardColorBook, type ColorBook } from "@/lib/color/color-books";

const storage = localforage.createInstance({ name: "infinite-canvas", storeName: "color_books" });
const booksKey = "books";

export const useColorBookStore = create<{
    books: ColorBook[];
    load: () => Promise<void>;
    importBook: (file: File) => Promise<ColorBook>;
    exportBook: (id: string, format: "json" | "csv" | "ase") => Blob | undefined;
    exportBookAsync: (id: string, format: "json" | "csv" | "ase") => Promise<Blob | undefined>;
    removeBook: (id: string) => Promise<void>;
}>()((set, get) => {
    let writes = Promise.resolve();
    const writeBooks = (update: (books: ColorBook[]) => ColorBook[]) => {
        const write = writes.then(async () => {
            const books = update(await storage.getItem<ColorBook[]>(booksKey) || []);
            await storage.setItem(booksKey, books);
            set({ books });
        });
        writes = write.catch(() => undefined);
        return write;
    };
    if (typeof window !== "undefined") {
        writes = storage.getItem<ColorBook[]>(booksKey).then((books) => {
            if (books) set({ books });
        }).catch(() => undefined);
    }
    return {
        books: [],
        load: () => writes,
        importBook: async (file) => {
            const book = await readColorBook(file);
            await writeBooks((books) => [...books, book]);
            return book;
        },
        exportBook: (id, format) => {
            const book = getLoadedStandardColorBook(id) || get().books.find((entry) => entry.id === id);
            return book && exportColorBook(book, format);
        },
        exportBookAsync: async (id, format) => {
            const standardBook = await loadStandardColorBook(id);
            if (standardBook) return exportColorBook(standardBook, format);
            await get().load();
            const book = get().books.find((entry) => entry.id === id);
            return book && exportColorBook(book, format);
        },
        removeBook: (id) => writeBooks((books) => books.filter((book) => book.id !== id)),
    };
});
