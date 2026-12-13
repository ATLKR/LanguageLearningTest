// Lumonopolis/lipsync-2d frontend, 16 kHz mono to 100 Hz fixed-normalized log mel.
export const features = String.raw`
def _slaney_bank():
    # 82 triangle edges, linear up to 1 kHz (15 Slaney mel), logarithmic above.
    step = np.log(6.4) / 27
    mel = np.linspace(64 * .015, 15 + np.log(7.8) / step, 82)
    hz = np.where(mel < 15, mel / .015, 1000 * np.exp((mel - 15) * step))
    bins = np.fft.rfftfreq(512, 1 / 16000)[:, None]
    slopes = (bins - hz[:-1]) / np.diff(hz)
    triangles = np.maximum(0, np.minimum(slopes[:, :-1], 1 - slopes[:, 1:]))
    return torch.as_tensor(triangles * (2 / (hz[2:] - hz[:-2])), dtype=torch.float32, device=device)

_mel_bank = _slaney_bank()
_mel_window = torch.as_tensor(np.hanning(401)[:-1], dtype=torch.float32, device=device)

def features(x):
    if x.numel() == 0:
        return x.new_empty((0, 80))
    # One gated gain per supplied audio block. Each window ends at its 10 ms hop.
    rms = x.square().mean(dtype=torch.float64).sqrt()
    gain = .125 / rms.clamp_min(.0125)
    gain = torch.where((rms > .005) & ((gain - 1).abs() >= .001), gain, 1.).float()
    frames = F.pad((x * gain).clamp(-1, 1), (240, 0)).unfold(0, 400, 160)
    spectrum = torch.fft.rfft(frames * _mel_window, n=512)
    power = spectrum.real.square() + spectrum.imag.square()
    return ((power @ _mel_bank + 1e-6).log() + 6) / 4
`;
