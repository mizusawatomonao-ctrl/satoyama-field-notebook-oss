declare module "piexifjs" {
  const piexif: {
    dump(exifObj: Record<string, Record<number, unknown>>): string;
    insert(exifBytes: string, jpegBinaryString: string): string;
    ImageIFD: Record<string, number>;
    ExifIFD: Record<string, number>;
    GPSIFD: Record<string, number>;
    TAGS: Record<string, Record<number, { name: string; type: string }>>;
  };
  export default piexif;
}
