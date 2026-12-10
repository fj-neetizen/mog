import zipfile, struct, json, sys
z = zipfile.ZipFile('public/models/face_landmarker.task')
b = z.read('geometry_pipeline_metadata_landmarks.binarypb')
def varint(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1; r |= (c & 0x7f) << s; s += 7
        if c < 0x80: return r, i
def fields(b):
    i = 0; out = []
    while i < len(b):
        k, i = varint(b, i); f, t = k >> 3, k & 7
        if t == 0: v, i = varint(b, i)
        elif t == 2: l, i = varint(b, i); v = b[i:i+l]; i += l
        elif t == 5: v = b[i:i+4]; i += 4
        elif t == 1: v = b[i:i+8]; i += 8
        else: raise Exception(t)
        out.append((f, t, v))
    return out
top = fields(b)

for f, t, v in top:
    if t == 2 and len(v) > 5000:
        for f2, t2, v2 in fields(v):
            print(' sub', f2, t2, len(v2) if isinstance(v2, bytes) else v2)
            if t2 == 2 and len(v2) % 4 == 0 and len(v2) > 8000 and f2 == 3:
                fl = struct.unpack('<%df' % (len(v2)//4), v2)
                verts = [fl[i:i+3] for i in range(0, len(fl), 5)]
                print(len(verts), verts[:2])
                json.dump(verts, open('tools/canonical.json', 'w'))
