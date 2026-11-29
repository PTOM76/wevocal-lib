//! VST2 の DLL を読み込み、2 秒の正弦波を 1024 サンプルずつ通して、かかった時間を出す（エミュレーターとの比較）。
//! cargo run --release --example vst2_bench -- <dll>
use std::time::Instant;
use wevocal_native::vst2::Vst2;

fn main() {
    let path = std::env::args().nth(1).expect("dll");
    let t = Instant::now();
    let mut p = Vst2::open(std::path::Path::new(&path), 48000.0, 1024).expect("open");
    println!("{}: 入力 {}、出力 {}、つまみ {}、読み込み {} ms", p.name, p.inputs, p.outputs, p.num_params(), t.elapsed().as_millis());
    let n = 1024;
    let mut l = vec![0.0f32; n];
    let mut r = vec![0.0f32; n];
    let (mut ol, mut or) = (vec![0.0f32; n], vec![0.0f32; n]);
    let t = Instant::now();
    let mut energy = 0.0f64;
    for b in 0..(96000 / n) {
        for i in 0..n {
            let x = (((b * n + i) as f32) * 2.0 * std::f32::consts::PI * 440.0 / 48000.0).sin() * 0.3;
            l[i] = x;
            r[i] = x;
        }
        p.process(&l, &r, &mut ol, &mut or);
        energy += ol.iter().map(|v| (*v as f64) * (*v as f64)).sum::<f64>();
    }
    let rms = (energy / 96000.0).sqrt();
    println!("2 秒分を {} ms（RMS {rms:.3}）", t.elapsed().as_millis());
}
