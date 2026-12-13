# @tandem输入一个列表，每个元素用空格分开
ls = list(map(int, input().split()))
ls.sort(reverse=True)
print(ls)
