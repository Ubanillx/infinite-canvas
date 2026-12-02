export type ColorBookSystem = "builtin" | "pantone-tcx" | "pantone-tpg" | "pantone-c" | "pantone-u" | "ral" | "custom";

export type ColorBookEntry = {
    code: string;
    name: string;
    nameZh?: string;
    hex: string;
    family?: string;
    lab?: [number, number, number];
};

export type ColorBookMeta = {
    id: string;
    name: string;
    nameZh?: string;
    brand?: string;
    system: ColorBookSystem;
    systemLabel?: string;
    substrate?: string;
    substrateZh?: string;
    applications?: string;
    applicationsZh?: string;
    builtin?: boolean;
    description?: string;
    count: number;
    createdAt: string;
};

export type ColorBook = Omit<ColorBookMeta, "count"> & {
    colors: ColorBookEntry[];
};

const families = {
    neutral: [
        ["Warm Oat", "暖燕麦", "D7C5AA"], ["Ivory", "象牙白", "F3EBDD"], ["Vanilla Cream", "香草奶油", "F1E3C9"], ["Linen", "亚麻白", "E6DED0"],
        ["Bone", "骨白", "DED8CB"], ["Parchment", "羊皮纸色", "DDD1B9"], ["Cashmere", "羊绒米灰", "BEAE9C"], ["Mushroom", "蘑菇灰", "A7998A"],
        ["Warm Pebble", "暖卵石灰", "9B9185"], ["Soft Greige", "柔米灰", "C7BEB3"], ["Fog Grey", "雾灰", "B1B0AD"], ["Pewter", "锡灰", "8B8A86"],
        ["Dove", "鸽灰", "92948F"], ["Flannel", "法兰绒灰", "77746D"], ["Charcoal", "木炭灰", "4A4744"], ["Soft Ink", "墨黑", "323331"],
    ],
    warm: [
        ["Honey", "蜂蜜黄", "C99147"], ["Marzipan", "杏仁糖", "E5CB9D"], ["Wheat", "小麦黄", "D3B782"], ["Camel", "浅驼", "BE9B73"],
        ["Caramel", "焦糖", "A8744C"], ["Toffee", "太妃棕", "9D6743"], ["Amber", "琥珀色", "BB7D35"], ["Mustard", "芥末黄", "AC8939"],
        ["Burnt Honey", "焙蜜色", "95642F"], ["Apricot", "杏桃色", "E4AE8F"], ["Dried Peach", "干桃色", "CB967B"], ["Sand Dune", "沙丘米", "C8AA88"],
        ["Soft Ochre", "柔赭黄", "B79454"], ["Ochre Dust", "赭黄灰", "A08155"], ["Biscuit", "烘焙米", "C5A078"], ["Cocoa", "可可棕", "755749"],
    ],
    terracotta: [
        ["Misty Clay", "雾陶棕", "AD7867"], ["Terracotta", "陶土红", "B46D53"], ["Red Clay", "红陶", "9E5543"], ["Tuscan Brick", "砖红", "924D43"],
        ["Rust", "铁锈红", "99583C"], ["Copper Blush", "铜粉色", "C98F7F"], ["Rose Dust", "玫瑰灰", "B78D8E"], ["Muted Blush", "藕粉", "D5AAA5"],
        ["Clay Rose", "陶玫瑰", "AA7377"], ["Mulberry", "桑葚紫", "754C5B"], ["Wine", "葡萄酒红", "683D49"], ["Dried Plum", "梅干紫", "705967"],
        ["Henna", "指甲花棕", "884936"], ["Sienna", "锡耶纳棕", "A36149"], ["Potters Slip", "陶泥粉", "CE9B8B"], ["Burnt Umber", "熟褐", "734D3D"],
    ],
    green: [
        ["Sage", "鼠尾草绿", "A2A890"], ["Pale Eucalyptus", "浅桉叶绿", "BDC7B7"], ["Olive", "橄榄绿", "777950"], ["Dry Olive", "干橄榄绿", "92906C"],
        ["Moss", "苔藓绿", "656C4C"], ["Forest", "森林绿", "405548"], ["Pine", "松针绿", "3C514E"], ["Juniper", "杜松绿", "596D64"],
        ["Fern", "蕨绿", "77876B"], ["Thyme", "百里香绿", "85896D"], ["Celadon", "青瓷绿", "A5B5A0"], ["Lichen", "地衣绿", "B0B497"],
        ["Avocado", "牛油果绿", "8A8C56"], ["Reed", "芦苇绿", "A4A37B"], ["Deep Moss", "深苔绿", "515641"], ["Bay Leaf", "月桂叶绿", "687661"],
    ],
    blue: [
        ["Mist Blue", "雾蓝", "9EAFBB"], ["Porcelain Blue", "青花浅蓝", "B4C4CF"], ["Denim", "丹宁蓝", "5C7487"], ["Slate Blue", "灰岩蓝", "687A8D"],
        ["Deep Sea", "深海蓝", "304D61"], ["Midnight Blue", "午夜蓝", "2B3B51"], ["Aegean", "爱琴海蓝", "5C7F8D"], ["Lagoon", "潟湖蓝", "4A7777"],
        ["Petrol", "灰调蓝绿", "36585F"], ["Soft Teal", "柔绿松石", "709997"], ["Rain Cloud", "雨云蓝灰", "818F9E"], ["Glacier", "冰川蓝", "C2D0D4"],
        ["Indigo Wash", "水洗靛蓝", "53627D"], ["Steel Blue", "钢蓝", "5B7480"], ["Lavender Grey", "薰衣草灰", "9C9CAB"], ["Dusk", "暮色蓝", "55566C"],
    ],
    wood: [
        ["Matte Walnut", "哑光胡桃", "665047"], ["White Oak", "白橡", "CBB291"], ["Smoked Walnut", "烟熏胡桃", "524037"], ["Natural Oak", "原色橡木", "B99A76"],
        ["Honey Oak", "蜜色橡木", "B2865D"], ["Pickled Oak", "漂白橡木", "D5C5AD"], ["Ashwood", "白蜡木", "CFBC9B"], ["Maple", "枫木", "DBC09D"],
        ["Birch", "桦木", "DDC7A8"], ["Teak", "柚木", "956D4B"], ["Cherrywood", "樱桃木", "A0715C"], ["Mahogany", "桃花心木", "764A41"],
        ["Wenge", "鸡翅木", "443631"], ["Ebony", "乌木", "39332F"], ["Cedar", "雪松木", "A5795F"], ["Rattan", "天然藤", "C0A176"],
    ],
    metal: [
        ["Champagne Gold", "香槟金", "C5AC84"], ["Gunmetal", "枪灰", "53575A"], ["Brushed Brass", "拉丝黄铜", "AE915D"], ["Antique Brass", "古铜黄", "93764D"],
        ["Satin Nickel", "缎面镍", "AFAEA4"], ["Soft Silver", "柔银", "B8BDBD"], ["Stainless Steel", "不锈钢灰", "A0A5A6"], ["Cast Iron", "铸铁灰", "4B4C49"],
        ["Brushed Copper", "拉丝紫铜", "AE7760"], ["Rose Gold", "玫瑰金", "C3978D"], ["Dark Bronze", "深青铜", "655745"], ["Oxidized Bronze", "氧化青铜", "686451"],
        ["Titanium", "钛灰", "767672"], ["Graphite", "石墨灰", "494A4B"], ["Burnished Gold", "抛光旧金", "A28750"], ["Zinc", "锌灰", "929998"],
    ],
};

export const furnitureColorBook: ColorBook = {
    id: "builtin-furniture-cmf",
    name: "Furniture CMF",
    nameZh: "家具 CMF 精选色卡",
    brand: "Built-in",
    system: "builtin",
    systemLabel: "CMF",
    substrate: "Curated sRGB palette",
    substrateZh: "家具精选色板",
    applications: "Quick indoor & outdoor furniture palettes",
    applicationsZh: "室内外家具快速配色",
    builtin: true,
    description: "112 furniture and interiors sRGB colors",
    createdAt: "2026-12-02T00:00:00.000Z",
    colors: Object.entries(families).flatMap(([family, rows]) => rows.map(([name, nameZh, hex]) => ({ family, name, nameZh, hex: `#${hex}` })))
        .map((color, index) => ({ ...color, code: `CMF-${String(index + 1).padStart(3, "0")}` })),
};

export const STANDARD_COLOR_BOOK_CATALOG: readonly ColorBookMeta[] = [
    {
        id: furnitureColorBook.id,
        name: furnitureColorBook.name,
        nameZh: furnitureColorBook.nameZh,
        brand: furnitureColorBook.brand,
        system: furnitureColorBook.system,
        systemLabel: furnitureColorBook.systemLabel,
        substrate: furnitureColorBook.substrate,
        substrateZh: furnitureColorBook.substrateZh,
        applications: furnitureColorBook.applications,
        applicationsZh: furnitureColorBook.applicationsZh,
        builtin: true,
        description: furnitureColorBook.description,
        count: furnitureColorBook.colors.length,
        createdAt: furnitureColorBook.createdAt,
    },
    {
        id: "standard-pantone-tcx",
        name: "PANTONE FHI Cotton Passport (TCX)",
        nameZh: "PANTONE FHI 棉布色卡 (TCX)",
        brand: "PANTONE",
        system: "pantone-tcx",
        systemLabel: "FHI",
        substrate: "Dyed cotton fabric",
        substrateZh: "染色棉布",
        applications: "Sofa fabrics, cushions, umbrella canopies, woven rope & textiles",
        applicationsZh: "沙发面料、坐垫靠枕、遮阳伞布料、编织绳等软装纺织品",
        builtin: true,
        description: "PANTONE Fashion, Home + Interiors Cotton Passport (TCX)",
        count: 2100,
        createdAt: "2026-12-02T00:00:00.000Z",
    },
    {
        id: "standard-pantone-tpg",
        name: "PANTONE FHI Color Guide (TPG)",
        nameZh: "PANTONE FHI 纸版色卡 (TPG)",
        brand: "PANTONE",
        system: "pantone-tpg",
        systemLabel: "FHI",
        substrate: "Lacquer coating on paper",
        substrateZh: "颜料涂覆纸",
        applications: "PE rattan, plastics, hard furniture, ceramics, PU leather & solid wood paint",
        applicationsZh: "PE 藤条、塑料注塑件、陶瓷桌面、仿皮/PU 皮革、硬质家具与实色漆",
        builtin: true,
        description: "PANTONE Fashion, Home + Interiors Color Guide (TPG)",
        count: 2100,
        createdAt: "2026-12-02T00:00:00.000Z",
    },
    {
        id: "standard-ral-k7",
        name: "RAL K7 CLASSIC",
        nameZh: "RAL K7 CLASSIC 油漆色卡",
        brand: "RAL",
        system: "ral",
        systemLabel: "RAL CLASSIC",
        substrate: "Industrial paint coating",
        substrateZh: "工业涂料色样",
        applications: "Aluminum & iron frames, powder coating, steel & industrial paints",
        applicationsZh: "铝合金/铁艺家具框架、金属粉末喷涂、钢材与工业油漆",
        builtin: true,
        description: "RAL K7 CLASSIC industrial paint color guide (216 colors)",
        count: 216,
        createdAt: "2026-12-02T00:00:00.000Z",
    },
    {
        id: "standard-pantone-c",
        name: "PANTONE Formula Guide Solid Coated (C)",
        nameZh: "PANTONE 铜版纸专色色卡 (C)",
        brand: "PANTONE",
        system: "pantone-c",
        systemLabel: "PMS",
        substrate: "Coated paper",
        substrateZh: "涂层纸张（铜版纸）",
        applications: "Color boxes, brochures, logos & coated packaging print",
        applicationsZh: "彩盒、产品画册、Logo、包装印刷",
        builtin: true,
        description: "PANTONE Formula Guide Solid Coated (C)",
        count: 1846,
        createdAt: "2026-12-02T00:00:00.000Z",
    },
    {
        id: "standard-pantone-u",
        name: "PANTONE Formula Guide Solid Uncoated (U)",
        nameZh: "PANTONE 非涂层纸专色色卡 (U)",
        brand: "PANTONE",
        system: "pantone-u",
        systemLabel: "PMS",
        substrate: "Uncoated paper",
        substrateZh: "非涂层纸张",
        applications: "Manuals, hang tags, shipping marks & uncoated paper print",
        applicationsZh: "说明书、普通纸张印刷、纸质吊牌、唛头",
        builtin: true,
        description: "PANTONE Formula Guide Solid Uncoated (U)",
        count: 1846,
        createdAt: "2026-12-02T00:00:00.000Z",
    },
];

const STANDARD_LOADERS: Record<string, () => Promise<{ default: (string | number)[][] }>> = {
    "standard-pantone-tcx": () => import("./books/pantone-tcx.json"),
    "standard-pantone-tpg": () => import("./books/pantone-tpg.json"),
    "standard-ral-k7": () => import("./books/ral-k7-classic.json"),
    "standard-pantone-c": () => import("./books/pantone-c.json"),
    "standard-pantone-u": () => import("./books/pantone-u.json"),
};

const standardBookCache = new Map<string, ColorBook>([[furnitureColorBook.id, furnitureColorBook]]);
const standardBookPending = new Map<string, Promise<ColorBook | null>>();

function expandEntries(rows: (string | number)[][]): ColorBookEntry[] {
    return rows.map(([code, name, nameZh, hex, family, l, a, b]) => {
        if (typeof code !== "string" || typeof name !== "string" || typeof hex !== "string") throw new Error("Invalid standard color entry");
        return {
            code,
            name,
            hex,
            ...(typeof nameZh === "string" && nameZh ? { nameZh } : {}),
            ...(typeof family === "string" && family ? { family } : {}),
            ...(typeof l === "number" && typeof a === "number" && typeof b === "number" ? { lab: [l, a, b] as [number, number, number] } : {}),
        };
    });
}

export function isStandardColorBookId(id: string): boolean {
    return STANDARD_COLOR_BOOK_CATALOG.some((meta) => meta.id === id);
}

export function getLoadedStandardColorBook(id: string): ColorBook | undefined {
    return standardBookCache.get(id);
}

export async function loadStandardColorBook(id: string): Promise<ColorBook | null> {
    const cached = standardBookCache.get(id);
    if (cached) return cached;
    const inflight = standardBookPending.get(id);
    if (inflight) return inflight;
    const meta = STANDARD_COLOR_BOOK_CATALOG.find((item) => item.id === id);
    const loader = STANDARD_LOADERS[id];
    if (!meta || !loader) return null;
    const task = loader()
        .then((mod) => {
            const { count: _count, ...bookMeta } = meta;
            const book: ColorBook = { ...bookMeta, colors: expandEntries(mod.default) };
            standardBookCache.set(id, book);
            return book;
        })
        .finally(() => {
            standardBookPending.delete(id);
        });
    standardBookPending.set(id, task);
    return task;
}

export async function loadAllStandardColorBooks(): Promise<ColorBook[]> {
    const loaded = await Promise.all(STANDARD_COLOR_BOOK_CATALOG.map((meta) => loadStandardColorBook(meta.id)));
    return loaded.filter((book): book is ColorBook => Boolean(book));
}

export function searchColorBook(book: ColorBook, keyword: string, family?: string) {
    const query = keyword.trim().toLowerCase();
    if (!query) return family ? book.colors.filter((entry) => entry.family === family) : book.colors;
    const compact = query.replace(/\s+/g, "");
    const brand = book.brand?.toLowerCase().replace(/\s+/g, "");
    const codeQuery = brand && compact.startsWith(brand) ? compact.slice(brand.length) : compact;
    const hexFirst: ColorBookEntry[] = [];
    const exact: ColorBookEntry[] = [];
    const prefix: ColorBookEntry[] = [];
    const contained: ColorBookEntry[] = [];
    const names: ColorBookEntry[] = [];
    const hexes: ColorBookEntry[] = [];
    for (const entry of book.colors) {
        if (family && entry.family !== family) continue;
        const code = entry.code.toLowerCase();
        const compactCode = code.replace(/\s+/g, "");
        const unbrandedCode = brand && compactCode.startsWith(brand) ? compactCode.slice(brand.length) : compactCode;
        const brandedCode = brand ? brand + unbrandedCode : compactCode;
        const suffix = book.system.startsWith("pantone-") ? code.match(/\s+(tcx|tpg|c|u)$/)?.[1] : undefined;
        const baseCode = suffix ? unbrandedCode.slice(0, -suffix.length) : unbrandedCode;
        const hexMatch = entry.hex.toLowerCase().includes(compact);
        if (query.startsWith("#") && hexMatch) {
            hexFirst.push(entry);
        } else if (compact === compactCode || codeQuery === unbrandedCode || codeQuery === baseCode) {
            exact.push(entry);
        } else if (brandedCode.startsWith(compact) || unbrandedCode.startsWith(codeQuery)) {
            prefix.push(entry);
        } else if (brandedCode.includes(compact) || unbrandedCode.includes(codeQuery)) {
            contained.push(entry);
        } else if ([entry.name, entry.nameZh].some((value) => {
            const lower = value?.toLowerCase();
            return lower?.includes(query) || (compact.length >= 2 && lower?.replace(/\s+/g, "").includes(compact));
        })) {
            names.push(entry);
        } else if (hexMatch) {
            hexes.push(entry);
        }
    }
    return hexFirst.concat(exact, prefix, contained, names, hexes);
}
