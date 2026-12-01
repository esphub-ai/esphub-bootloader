#!/usr/bin/env python3
"""Cold-boot three Launcher resize phases and one App phase on disposable QEMU flash."""
import argparse
from pathlib import Path
import json
import struct
import subprocess
import sys
import tempfile
import time


def partitions(contents):
    rows = {}
    for offset in range(0, 0xc00, 32):
        magic, _, _, start, size, name, _ = struct.unpack_from('<HBBII16sI', contents, offset)
        if magic != 0x50aa:
            break
        rows[name.rstrip(b'\0').decode()] = (start, size)
    return rows


def run(build, qemu, work, table_override=None):
    args = json.loads((build / 'flasher_args.json').read_text())
    table_address = int(args['partition-table']['offset'], 0)
    table_file = table_override or (build / args['partition-table']['file'])
    baseline = table_file.read_bytes()
    assert 0xc00 <= len(baseline) <= 0x1000, 'Expected an ESP-IDF binary partition table'
    fixed = partitions(baseline)
    app_start, initial_app_size = fixed['app']
    assert app_start + initial_app_size == fixed['data'][0]
    # Every raw partition entry before app is immutable, not just Launcher sizes.
    prefix_size = list(fixed).index('app') * 32
    assert prefix_size > 0
    print(f'Initial app: {app_start:#x}, size={initial_app_size:#x}; '
          f'partition prefix: {prefix_size} bytes', flush=True)
    app_file = args['app']['file']
    image = (build / app_file).read_bytes()
    flash = work / 'flash.bin'
    assert len(image) <= initial_app_size
    # Rebuild the merge list rather than flashing at the compiled layout's app
    # address first: in an old table that address can belong to Launcher B.
    files = {int(address, 0): build / filename
             for address, filename in args['flash_files'].items()
             if int(address, 0) not in (table_address, int(args['app']['offset'], 0))}
    assert app_start not in files
    files[table_address] = table_file
    # Boot phase 0 in Launcher A, with the same app image also installed in app.
    # Keep both Launcher slots nonempty so an accidental prefix erase is detectable.
    assert len(image) <= fixed['launcher_a'][1]
    standby = work / 'standby-sentinel.bin'
    standby.write_bytes(b'\x3c' * fixed['launcher_b'][1])
    files[fixed['launcher_a'][0]] = build / app_file
    files[fixed['launcher_b'][0]] = standby
    files[app_start] = build / app_file
    command = [sys.executable, '-m', 'esptool', '--chip', 'esp32s3', 'merge_bin',
               '-o', str(flash), '--fill-flash-size', args['flash_settings']['flash_size']]
    for key in ('flash_mode', 'flash_freq', 'flash_size'):
        command.extend([f'--{key}', args['flash_settings'][key]])
    for address, filename in sorted(files.items()):
        command.extend([hex(address), str(filename)])
    subprocess.run(command, cwd=build, check=True)
    original = flash.read_bytes()
    assert sum(fixed['data']) == len(original), 'Table and compiled flash size differ'
    assert original[table_address:table_address + len(baseline)] == baseline
    assert original[app_start:app_start + len(image)] == image
    for phase in range(4):
        uart = work / f'uart-{phase}.log'
        uart.touch()
        with (work / f'qemu-{phase}.log').open('w+') as stream, subprocess.Popen([
            qemu, '-M', 'esp32s3', '-display', 'none', '-monitor', 'none', '-serial', f'file:{uart}',
            '-no-reboot', '-nic', 'none', '-drive', f'file={flash},if=mtd,format=raw,cache=writethrough',
        ], stdin=subprocess.DEVNULL, stdout=stream, stderr=stream) as proc:
            try:
                deadline = time.monotonic() + 30
                mark = f'RESIZE PROBE PASS {phase}' if phase < 3 else 'APP BOOT PROBE PASS'
                while time.monotonic() < deadline:
                    output = uart.read_text(errors='replace')
                    if mark in output:
                        break
                    if proc.poll() is not None or any(s in output for s in ('assert failed', 'Guru Meditation', 'abort()', 'ESP_ERROR_CHECK failed')):
                        raise RuntimeError(output + (work / f'qemu-{phase}.log').read_text())
                    time.sleep(0.03)
                else:
                    raise RuntimeError(output + (work / f'qemu-{phase}.log').read_text())
            finally:
                proc.terminate()
                proc.wait(timeout=5)
        after = flash.read_bytes()
        active = partitions(after[table_address:table_address + 0xc00])
        assert after[table_address:table_address + prefix_size] == baseline[:prefix_size]
        assert active['app'] == (app_start, (5 if phase == 0 else 4) * 1048576)
        assert active['data'][0] == sum(active['app']) and sum(active['data']) == len(after)
        assert {k: active[k] for k in fixed if k not in ('app', 'data')} == {
            k: v for k, v in fixed.items() if k not in ('app', 'data')}
        for name in ('launcher_a', 'launcher_b'):
            start, size = fixed[name]
            assert after[start:start + size] == original[start:start + size]
        assert after[app_start:app_start + len(image)] == image
        print(mark, active['app'], active['data'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build', type=Path, help='ESP-IDF build directory for this probe')
    parser.add_argument('--qemu', default='qemu-system-xtensa')
    parser.add_argument('--table-override', type=Path,
                        help='Binary partition table to flash instead of the build table; '
                             'reuses the exact compiled app.bin at the selected app offset '
                             '(flash capacity must match the build)')
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='esphub-resize-') as directory:
        run(options.build.resolve(), options.qemu, Path(directory),
            options.table_override.resolve() if options.table_override else None)
