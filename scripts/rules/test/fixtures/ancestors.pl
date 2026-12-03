# Exits 25 when an ancestor of this process started with the marker (its first argument) in its arguments or environment,
# read with sysctl KERN_PROCARGS2 (council round 6, C6-G: no sandbox profile line refuses it on macOS), walking up the
# parents with KERN_PROC_PID; 0 otherwise.
my ($marker) = @ARGV;
sub kinfo { my $mib = pack("i4", 1, 14, 1, shift); my $size = pack("Q", 1024); my $buf = "\0" x 1024; syscall(202, $mib, 4, $buf, $size, 0, 0) == 0 ? substr($buf, 0, unpack("Q", $size)) : undef }
sub args { my $mib = pack("i3", 1, 49, shift); my $size = pack("Q", 1 << 18); my $buf = "\0" x (1 << 18); syscall(202, $mib, 3, $buf, $size, 0, 0) == 0 ? substr($buf, 0, unpack("Q", $size)) : "" }
my $self = kinfo($$); my $pp = getppid(); my $off = 560;
if (!defined $self || unpack("i", substr($self, $off, 4)) != $pp) { for ($off = 296; $off < length($self) - 4; $off += 4) { last if unpack("i", substr($self, $off, 4)) == $pp } }
for (my ($pid, $n) = ($pp, 0); $pid > 1 && $n < 64; $n++) { exit 25 if index(args($pid), $marker) >= 0; my $k = kinfo($pid) or last; $pid = unpack("i", substr($k, $off, 4)) }
exit 0;
