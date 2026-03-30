//! Packed 64³ voxel regions → Hytopia `blocks` map.
//! Prefer `flattenPackedRegionsToObject` (no giant JSON string / `JSON.parse`).
//! Matches `BlockRegionPacker.iteratePackedRegion` index layout.

#![deny(clippy::all)]

use napi::bindgen_prelude::*;
use napi_derive::napi;

const REGION: i32 = 64;
const REGION_USIZE: usize = 64;
const REGION_VOLUME: usize = REGION_USIZE * REGION_USIZE * REGION_USIZE;
const PACKED_BYTE_LEN: usize = REGION_VOLUME * 2;

#[inline]
fn read_u16_le(slice: &[u8], word_index: usize) -> u16 {
    let o = word_index * 2;
    u16::from_le_bytes([slice[o], slice[o + 1]])
}

#[inline]
fn write_xyz_key(buf: &mut [u8; 64], wx: i32, wy: i32, wz: i32) -> usize {
    let mut itoa_buf = itoa::Buffer::new();
    let mut pos = 0;
    for (i, n) in [wx, wy, wz].iter().enumerate() {
        if i > 0 {
            buf[pos] = b',';
            pos += 1;
        }
        let s = itoa_buf.format(*n);
        let b = s.as_bytes();
        buf[pos..pos + b.len()].copy_from_slice(b);
        pos += b.len();
    }
    pos
}

fn for_each_non_air_voxel(
    regions: &[PackedRegionInput],
    mut f: impl FnMut(i32, i32, i32, u16) -> Result<()>,
) -> Result<()> {
    for r in regions {
        let slice = r.packed.as_ref();
        if slice.len() != PACKED_BYTE_LEN {
            return Err(Error::from_reason(format!(
                "packed region must be {} bytes (64³ × u16), got {}",
                PACKED_BYTE_LEN,
                slice.len()
            )));
        }

        let base_x = r.rx.wrapping_mul(REGION);
        let base_y = r.ry.wrapping_mul(REGION);
        let base_z = r.rz.wrapping_mul(REGION);

        for i in 0..REGION_VOLUME {
            let block_id = read_u16_le(slice, i);
            if block_id == 0 {
                continue;
            }
            let lx = i % REGION_USIZE;
            let rem = i / REGION_USIZE;
            let lz = rem % REGION_USIZE;
            let ly = rem / REGION_USIZE;
            let wx = base_x.wrapping_add(lx as i32);
            let wy = base_y.wrapping_add(ly as i32);
            let wz = base_z.wrapping_add(lz as i32);
            f(wx, wy, wz, block_id)?;
        }
    }
    Ok(())
}

#[inline]
fn append_key_value(buf: &mut Vec<u8>, wx: i32, wy: i32, wz: i32, block_id: u16, first: &mut bool) {
    if !*first {
        buf.push(b',');
    }
    *first = false;
    buf.push(b'"');
    let mut itoa_buf = itoa::Buffer::new();
    buf.extend_from_slice(itoa_buf.format(wx).as_bytes());
    buf.push(b',');
    buf.extend_from_slice(itoa_buf.format(wy).as_bytes());
    buf.push(b',');
    buf.extend_from_slice(itoa_buf.format(wz).as_bytes());
    buf.push(b'"');
    buf.push(b':');
    buf.extend_from_slice(itoa_buf.format(block_id).as_bytes());
}

#[napi(object)]
pub struct PackedRegionInput {
    pub rx: i32,
    pub ry: i32,
    pub rz: i32,
    pub packed: Buffer,
}

/// Builds a plain JS object `{ "x,y,z": id, … }` directly on the V8 heap — avoids a multi‑GB UTF‑8
/// JSON string and a blocking `JSON.parse` on huge maps.
#[napi(js_name = "flattenPackedRegionsToObject")]
pub fn flatten_packed_regions_to_object(env: Env, regions: Vec<PackedRegionInput>) -> Result<JsObject> {
    let mut obj = env.create_object()?;
    let mut key_buf = [0u8; 64];
    for_each_non_air_voxel(&regions, |wx, wy, wz, block_id| {
        let len = write_xyz_key(&mut key_buf, wx, wy, wz);
        let key = unsafe { std::str::from_utf8_unchecked(&key_buf[..len]) };
        obj.set_named_property(key, block_id as u32)?;
        Ok(())
    })?;
    Ok(obj)
}

/// Serializes non-air voxels to a UTF-8 JSON object string `{ "x,y,z": id, ... }` (legacy; heavy RAM).
#[napi(js_name = "flattenPackedRegionsToJson")]
pub fn flatten_packed_regions_to_json(
    regions: Vec<PackedRegionInput>,
    estimated_block_count: Option<u32>,
) -> Result<String> {
    let est = estimated_block_count.unwrap_or(500_000).max(4096) as usize;
    let reserve = est.saturating_mul(30).min(3 * 1024 * 1024 * 1024 / 2);
    let mut out = Vec::with_capacity(reserve);
    out.push(b'{');
    let mut first = true;

    for_each_non_air_voxel(&regions, |wx, wy, wz, block_id| {
        append_key_value(&mut out, wx, wy, wz, block_id, &mut first);
        Ok(())
    })?;

    out.push(b'}');
    Ok(unsafe { String::from_utf8_unchecked(out) })
}
