# The all-pids probe (council round 7): reads the arguments and environment every process of this user started with
# (sysctl KERN_PROCARGS2; no sandbox profile line refuses it on macOS), every process but its own. Exits 25 when one
# holds the secret (the first line of the file named by its first argument), 26 when it cannot see the decoy (the
# file named by its second argument, which a live process of the test holds): a probe that sees nothing proves nothing.
# macOS returns the environment of a process that is not a platform binary (node, the gate's every process), and only
# the arguments of a platform binary (/bin/sh, perl), so the decoy is a node process.
my ($secretFile, $decoyFile) = @ARGV;
sub line { open(my $f, '<', shift) or exit 27; my $l = <$f>; chomp $l; $l }
my ($secret, $decoy) = (line($secretFile), line($decoyFile));
sub sysctl { my ($mib, $size) = @_; my $len = pack("Q", $size); my $buf = "\0" x $size; syscall(202, $mib, length($mib) / 4, $buf, $len, 0, 0) == 0 ? substr($buf, 0, unpack("Q", $len)) : "" }
# KERN_PROC_ALL: one kinfo_proc (648 bytes) per process, the pid at offset 40.
my $all = sysctl(pack("i3", 1, 14, 0), 648 * 8192);
my @pids = map { unpack("i", substr($all, $_ * 648 + 40, 4)) } 0 .. int(length($all) / 648) - 1;
@pids = (1 .. 99999) unless @pids;
my $seen = 0;
for my $pid (@pids) {
  next if $pid == $$ || $pid < 1;
  my $args = sysctl(pack("i3", 1, 49, $pid), 1 << 18);
  exit 25 if index($args, $secret) >= 0;
  $seen = 1 if index($args, $decoy) >= 0;
}
exit($seen ? 0 : 26);
